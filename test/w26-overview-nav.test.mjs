import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { buildFeatureTimeline, featureFullName, featureName } from "../src/featureTimelineLogic.ts";

const root = resolve(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "vs-w26-overview-nav-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const fxSrc = readFileSync(join(root, "src", "FeatureTimelineView.tsx"), "utf8");
const fxCode = transformSync("FeatureTimelineView.tsx", fxSrc, { lang: "tsx", jsx: { runtime: "classic" } }).code
  .replace(/^import \{([^}]*)\} from "react";$/m, (_, names) => `const {${names.replace(/\btype \w+,?/g, "")}} = React;`)
  .replace(/^import \{([^}]*)\} from "\.\/[^"]+";$/gm, (_, names) => `const {${names.replace(/\btype \w+,?/g, "")}} = new Proxy({}, { get: (_, k) => k === "useInboxCards" ? () => [] : k === "liveErrors" ? r => r.errors ?? [] : k === "explainCode" ? c => c : () => null });`)
  .replace(/^import type .*$/gm, "");
writeFileSync(join(dir, "FeatureTimelineView.mjs"), `import React from ${JSON.stringify(import.meta.resolve("react"))};\n` + fxCode);
const { FeatureTimelineView, errorGroupDomId } = await import(pathToFileURL(join(dir, "FeatureTimelineView.mjs")).href);

test("idea-3545 (2): buildFeatureTimeline preserves untruncated fullName while clipping row name at 80 chars", () => {
  const longGoal = "Implement a comprehensive end-to-end timeline status reporting widget with full fidelity across narrow viewports and detail views";
  assert.ok(featureName(longGoal).length <= 80);
  assert.equal(featureFullName(longGoal), longGoal);
  const tl = buildFeatureTimeline({
    status: {
      projects: {},
      work: [{ workId: "w-long", project: "vibesquad", lane: "desk", state: "building" }],
      laneNext: { "vibesquad/desk": [{ id: "w-long", goal: longGoal, status: "running" }] },
    },
    projectId: "vibesquad",
    pending: [],
    views: [{
      team: { id: "vibesquad", lanes: [{ id: "desk", name: "Desk" }] },
      lanes: [{
        lane: { id: "desk", name: "Desk" },
        members: [{ agent: { id: "a1", status: "running", labels: { unit: "w-long" }, createdAt: "2026-12-21T10:00:00Z", updatedAt: "2026-12-22T10:00:00Z", cwd: "/x" }, kind: "worker", agentType: "implement", attention: null }],
      }],
    }],
    now: 2_000_000_000_000,
  });
  const built = tl.shown.find(r => r.fullName === longGoal);
  assert.ok(built, `expected a shown row with untruncated fullName, got: ${JSON.stringify(tl.shown.map(r => ({ name: r.name, fullName: r.fullName })))}`);
  assert.ok(built.name.length <= 80);
  assert.ok(built.name.endsWith("…"));
});

test("w26-overview-nav item 4: buildFeatureTimeline preserves fullName for promiseTitle and proposalTitle candidates", () => {
  const longPromise = "Deliver reliable project overview navigation history handling across reloads and rapid station switches";
  const longProposal = "Consolidate pending proposal titles inside the feature timeline detail view without silent truncation";
  assert.ok(longPromise.length > 80 && longProposal.length > 80);
  const tl = buildFeatureTimeline({
    status: {
      projects: {},
      work: [
        { workId: "w-prom", project: "vibesquad", lane: "desk", state: "blocked", authRevision: 1, blockedReason: "paused", promiseRef: "p-long" },
        { workId: "w-prop", project: "vibesquad", lane: "desk", state: "blocked", blockedReason: "paused", promiseRef: "proposal:prop-long" },
      ],
      laneNext: {},
      promises: [
        { proposalId: "p-long", revision: 2, title: longPromise, project: "vibesquad", state: "active", workIds: [] },
      ],
    },
    projectId: "vibesquad",
    pending: [
      { teamId: "vibesquad", proposal: { id: "prop-long", title: longProposal, lanes: [] } },
    ],
    views: [{ team: { id: "vibesquad", lanes: [{ id: "desk", name: "Desk" }] }, lanes: [] }],
    now: 2_000_000_000_000,
  });
  const promRow = tl.shown.find(r => r.workIds?.includes("w-prom")) ?? tl.quiet.find(r => r.workIds?.includes("w-prom"));
  const propRow = tl.shown.find(r => r.workIds?.includes("w-prop")) ?? tl.quiet.find(r => r.workIds?.includes("w-prop"));
  assert.ok(promRow, `expected row for w-prom, got shown=${JSON.stringify(tl.shown)} quiet=${JSON.stringify(tl.quiet)}`);
  assert.equal(promRow.fullName, longPromise, "promiseTitle candidate must preserve untruncated fullName");
  assert.ok(promRow.name.length <= 80 && promRow.name.endsWith("…"));
  assert.ok(propRow, `expected row for w-prop, got shown=${JSON.stringify(tl.shown)} quiet=${JSON.stringify(tl.quiet)}`);
  assert.equal(propRow.fullName, longProposal, "proposalTitle candidate must preserve untruncated fullName");
  assert.ok(propRow.name.length <= 80 && propRow.name.endsWith("…"));
});

const row = (key, over = {}) => ({
  key,
  name: key,
  nameSource: "job",
  state: "running",
  next: null,
  reason: null,
  reasonCode: null,
  ask: null,
  tool: null,
  agentIds: ["a1"],
  laneIds: ["desk"],
  dismissAgent: null,
  errors: [],
  onlyErrors: false,
  stopped: false,
  ...over,
});

test("idea-3546: errorGroupDomId differentiates errors sharing the first 40 characters", () => {
  const prefix = "Provider connection timed out after 30000ms while waiting for ";
  const a = errorGroupDomId(prefix + "stream A");
  const b = errorGroupDomId(prefix + "stream B");
  assert.notEqual(a, b, "distinct errors sharing first 40 chars must have distinct DOM ids");
  assert.equal(a, errorGroupDomId(prefix + "stream A"), "id must be deterministic");
  assert.match(a, /^fx-eg-[A-Za-z0-9-]+-[a-z0-9]+$/);
});

test("idea-3545 (1)(2): detail omits raw @lane handle, avoids single-lane repeat, and shows fullName", () => {
  const longName = "Implement a comprehensive end-to-end timeline status reporting widget with full fidelity across narrow viewports and detail views";
  const shortName = longName.slice(0, 79) + "…";
  const tl = {
    known: true,
    shown: [row("f1", { name: shortName, fullName: longName, laneIds: ["desk"] })],
    quiet: [],
    coming: [],
    approved: [],
    counts: { now: 1, needsYou: 0, coming: 0, done: null },
    doneWindow: "",
  };
  const htmlSingle = renderToStaticMarkup(React.createElement(FeatureTimelineView, {
    timeline: tl,
    live: true,
    gateNote: "",
    selectedKey: "f1",
    onSelect() {},
    onAsk() {},
    laneName: id => (id === "desk" ? "Desk Redesign" : id === "art" ? "Art Direction" : id),
  }));
  assert.ok(htmlSingle.includes(`title="${longName}">${longName}</strong>`), "detail heading shows full untruncated name");
  assert.doesNotMatch(htmlSingle, /@desk/, "detail must not leak raw @lane handle");
  assert.doesNotMatch(htmlSingle, /data-testid="fx-detail-lanes"/, "single-lane detail must not repeat the lane name in footer");

  const htmlMulti = renderToStaticMarkup(React.createElement(FeatureTimelineView, {
    timeline: { ...tl, shown: [row("f1", { name: shortName, fullName: longName, laneIds: ["desk", "art"] })] },
    live: true,
    gateNote: "",
    selectedKey: "f1",
    onSelect() {},
    onAsk() {},
    laneName: id => (id === "desk" ? "Desk Redesign" : id === "art" ? "Art Direction" : id),
  }));
  assert.match(htmlMulti, /data-testid="fx-detail-lanes">Lanes: Desk Redesign, Art Direction<\/small>/);
  assert.doesNotMatch(htmlMulti, /@desk|@art/);
});

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const ERR_PREFIX = "Provider connection timed out after 30000ms while calling ";
const TEAMS = [
  {
    id: "vibesquad",
    name: "VibeSquad",
    lanes: [
      { id: "hub", name: "Hub", hub: true },
      { id: "desk", name: "Desk Redesign" },
      { id: "art", name: "Art Direction" },
    ],
  },
  {
    id: "other",
    name: "OtherProject",
    lanes: [
      { id: "hub", name: "Hub", hub: true },
      { id: "alpha", name: "Alpha" },
    ],
  },
];

async function withApp(t, { skin = "off", agents, scheduler, decisions = [], answerHandler = null, url = "/?team=vibesquad&focus=1", viewport = { width: 1440, height: 900 } }, body) {
  const skinInit = skin === "off" ? `localStorage.setItem("vs.skin","off");` : `localStorage.setItem("vs.skin","final-mock");`;
  const schedJson = JSON.stringify(scheduler ?? { projects: { vibesquad: { waveNumber: 1 } }, work: [], laneNext: {}, promises: [] });
  let decisionItems = [...decisions];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      defaultTimeout: 8000,
      contextOptions: { viewport, colorScheme: "dark" },
      initScript: `${skinInit}localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2"); localStorage.setItem("vs.timeline.promiseView.v2", "timeline");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.theme","dark");
        window.EventSource = class { constructor(){ setTimeout(()=>{this.onopen&&this.onopen(); this.onmessage({data:JSON.stringify({kind:"connected"})}); this.onmessage({data:JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})});},50);} close(){} addEventListener(){} };`,
      routeHandlers: [
        ["**/__vibesquad/**", r => r.request().method() === "GET" ? r.fallback() : r.fulfill({ status: 403, json: { ok: false } })],
        ["**/api/teams", r => r.fulfill({ json: { teams: TEAMS, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
        ["**/__vibesquad/settings", r => r.request().method() === "POST" ? r.fulfill({ json: { ok: true } }) : r.fallback()],
        ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad", "other"] } })],
        ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
        ["**/__vibesquad/scheduler/status", r => r.fulfill({ json: JSON.parse(schedJson) })],
        [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: true }] } })],
        [/\/__vibesquad\/return(?:\?|$)/, r => r.fulfill({ json: { projects: [] } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: decisionItems } })],
        ...(answerHandler ? [["**/__vibesquad/decisions/answer", r => answerHandler(r, next => { decisionItems = next; })]] : []),
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
        [/\/__vibesquad\/proposals(?:\/|\?|$)/, r => r.fulfill({ json: { ok: true, items: [], proposals: [], stages: {} } })],
      ],
      url: baseUrl + url,
    });
    await body(page, { setDecisions(next) { decisionItems = next; } });
  });
}

test("idea-3560 (1)(2)(3): Project overview focuses heading, closes on browser Back, reopens on Forward, and exits on station click", { skip, timeout: 90_000 }, async t => {
  const agents = [
    { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
  ];
  for (const skin of ["off", "final-mock"]) {
    await withApp(t, { skin, agents, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline" }, async page => {
      await page.locator("#station-tab-timeline").waitFor();
      if (skin === "off") {
        await page.locator(".shell-v2-cockpit-menu > summary").click();
        await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Project overview", exact: true }).click();
      } else {
        await page.getByTestId("shell-v2-mock-more-trigger").click();
        await page.getByTestId("shell-v2-mock-overview").click();
      }
      const title = page.getByTestId("boring-overview-title");
      await title.waitFor();
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "boring-overview-title", null, { timeout: 10_000 });
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "boring-overview-title", `${skin}: focus lands on overview heading`);

      // Browser Back closes overview without leaving VibeSquad.
      await page.goBack();
      await page.waitForFunction(() => {
        const t = document.querySelector('[data-testid="boring-overview-title"]');
        return !t || getComputedStyle(t).display === "none" || !t.checkVisibility?.();
      }, null, { timeout: 10_000 });
      assert.ok(page.url().includes("team=vibesquad"), `${skin}: Back stays in VibeSquad (${page.url()})`);
      await page.getByTestId("shell-v2-station-panel").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await page.getByTestId("shell-v2-station-panel").isVisible(), true, `${skin}: station panel visible again after Back`);

      // Forward reopens overview.
      await page.goForward();
      await title.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await title.isVisible(), true, `${skin}: Forward reopens overview`);

      // Clicking a station tab directly exits overview cleanly.
      await page.locator("#station-tab-usage").click();
      await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-station-panel"]')?.getAttribute("aria-labelledby") === "station-tab-usage", null, { timeout: 10_000 });
      // Let the overview unmount and the pressed mark settle under load before asserting the (unchanged) end state.
      await page.waitForFunction(() => !document.querySelector('[data-testid="boring-overview-title"]') && document.querySelector("#station-tab-usage")?.getAttribute("aria-pressed") === "true", null, { timeout: 10_000 });
      assert.equal(await page.getByTestId("boring-overview-title").count(), 0, `${skin}: opening station from overview clears overview state`);
      assert.equal(await page.locator("#station-tab-usage").getAttribute("aria-pressed"), "true", `${skin}: station tab marked active after exiting overview`);
    });
  }
});

test("w26-overview-nav items 1, 3: close by button pops entry so Back leaves timeline, cycles add no dead entries, pushed state is overview-only, and async races stay safe", { skip, timeout: 90_000 }, async t => {
  const agents = [
    { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
  ];
  const openOverview = async (page, skin) => {
    if (skin === "off") {
      await page.locator(".shell-v2-cockpit-menu > summary").click();
      await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Project overview", exact: true }).click();
    } else {
      await page.getByTestId("shell-v2-mock-more-trigger").click();
      await page.getByTestId("shell-v2-mock-overview").click();
    }
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible" });
  };
  const closeByButton = async (page, skin) => {
    if (skin === "off") {
      await page.getByRole("button", { name: "Back to Cockpit", exact: true }).click();
    } else {
      await page.getByTestId("boring-overview-back-cockpit").click();
    }
    await page.waitForFunction(() => !document.querySelector('[data-testid="boring-overview-title"]'), null, { timeout: 4000 });
  };
  for (const skin of ["off", "final-mock"]) {
    await withApp(t, { skin, agents, url: "/?team=vibesquad&focus=1&agent=station%3Ausage" }, async page => {
      await page.locator("#station-tab-timeline").waitFor();
      // Navigate to timeline so there is a real previous station entry behind it.
      if (skin === "final-mock") {
        await page.locator("#station-tab-timeline").click();
        await page.waitForFunction(() => location.search.includes("agent=station%3Atimeline"));
      } else {
        await page.evaluate(() => {
          history.pushState(null, "", "/?team=vibesquad&focus=1&agent=station%3Atimeline");
          dispatchEvent(new PopStateEvent("popstate"));
        });
        await page.waitForFunction(() => location.search.includes("agent=station%3Atimeline"));
      }

      // Item 3: seed foreign history.state keys before opening overview; overview must push ONLY { vsOverview: true }.
      await page.evaluate(() => {
        history.replaceState({ usage: 1, usageDepth: 2, phoneTryViewer: "x", phoneWorkerPushed: true, conferenceFromHub: true }, "", location.href);
      });
      const baseLen = await page.evaluate(() => history.length);
      await openOverview(page, skin);
      const pushedState = await page.evaluate(() => history.state);
      assert.deepEqual(pushedState, { vsOverview: true }, `${skin}: overview history.state must not copy previous entry's flags`);
      assert.equal(await page.evaluate(() => history.length), baseLen + 1, `${skin}: opening overview pushes one entry`);

      // Item 1: multiple open/close cycles must not accumulate dead entries.
      await closeByButton(page, skin);
      await page.waitForFunction(() => !history.state?.vsOverview, null, { timeout: 4000 });
      assert.equal(await page.evaluate(() => history.length), baseLen + 1, `${skin}: close pops instead of leaving an extra entry on stack`);
      for (let i = 0; i < 3; i++) {
        await openOverview(page, skin);
        await closeByButton(page, skin);
        await page.waitForFunction(() => !history.state?.vsOverview, null, { timeout: 4000 });
      }
      assert.equal(await page.evaluate(() => history.length), baseLen + 1, `${skin}: repeated open/close cycles must not grow history.length`);

      // Item 1: close by button, then browser Back goes directly to station:usage (no dead entry).
      await openOverview(page, skin);
      await closeByButton(page, skin);
      await page.waitForFunction(() => !history.state?.vsOverview, null, { timeout: 4000 });
      await page.goBack();
      await page.waitForFunction(() => location.search.includes("agent=station%3Ausage"), null, { timeout: 4000 });
      assert.ok(page.url().includes("agent=station%3Ausage"), `${skin}: Back after button close lands on previous entry, got ${page.url()}`);

      // Move back to timeline for async race tests.
      await page.goForward();
      await page.waitForFunction(() => location.search.includes("agent=station%3Atimeline"), null, { timeout: 4000 });

      // Async race A: quick reopen immediately after Back to Cockpit click (before popstate fires).
      await openOverview(page, skin);
      await page.evaluate(() => {
        const closeBtn = document.querySelector('[data-testid="boring-overview-back-cockpit"]')
          ?? [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Back to Cockpit");
        closeBtn.click();
        const openBtn = document.querySelector('[data-testid="shell-v2-mock-overview"]')
          ?? [...document.querySelectorAll(".shell-v2-cockpit-menu button")].find(b => b.textContent?.trim() === "Project overview");
        openBtn.click();
      });
      await page.waitForTimeout(250);
      assert.equal(await page.getByTestId("boring-overview-title").isVisible(), true, `${skin}: quick reopen stays open after pending pop`);
      assert.deepEqual(await page.evaluate(() => history.state), { vsOverview: true }, `${skin}: quick reopen keeps { vsOverview: true } on top`);

      // Async race B: open station immediately after Back to Cockpit click (before popstate fires).
      await page.evaluate(() => {
        const closeBtn = document.querySelector('[data-testid="boring-overview-back-cockpit"]')
          ?? [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Back to Cockpit");
        closeBtn.click();
        document.querySelector("#station-tab-usage").click();
      });
      await page.waitForTimeout(250);
      assert.equal(await page.getByTestId("boring-overview-title").count(), 0, `${skin}: station opened during close stays out of overview`);
      assert.equal(await page.getByTestId("shell-v2-station-panel").getAttribute("aria-labelledby"), "station-tab-usage", `${skin}: Usage station remains active after pending pop`);
      if (skin === "final-mock") {
        assert.ok(page.url().includes("agent=station%3Ausage"), `${skin}: URL updates to station:usage after pending pop, got ${page.url()}`);
      }
    });
  }
});

test("w26-overview-nav item 2: reload with overview open clears vsOverview so station -> Back never reopens it", { skip, timeout: 90_000 }, async t => {
  const agents = [
    { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
  ];
  await withApp(t, { skin: "final-mock", agents, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline" }, async page => {
    await page.locator("#station-tab-timeline").waitFor();
    await page.getByTestId("shell-v2-mock-more-trigger").click();
    await page.getByTestId("shell-v2-mock-overview").click();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible" });
    assert.equal(await page.evaluate(() => Boolean(history.state?.vsOverview)), true);

    await page.reload({ waitUntil: "load" });
    await page.locator("#station-tab-timeline").waitFor();
    await page.getByTestId("boring-overview-title").waitFor({ state: "detached", timeout: 10_000 });
    await page.getByTestId("shell-v2-station-panel").waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector("#station-tab-timeline")?.getAttribute("aria-selected") === "true"
      || document.querySelector("#station-tab-timeline")?.getAttribute("aria-pressed") === "true"
      || document.querySelector('[data-testid="shell-v2-station-panel"]')?.getAttribute("aria-labelledby") === "station-tab-timeline", null, { timeout: 10_000 });
    assert.equal(await page.getByTestId("boring-overview-title").count(), 0, "overview starts closed after reload");
    assert.equal(await page.evaluate(() => Boolean(history.state?.vsOverview)), false, "stale vsOverview flag cleared on load");

    await page.locator("#station-tab-usage").click();
    await page.waitForFunction(() => location.search.includes("agent=station%3Ausage"), null, { timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-station-panel"]')?.getAttribute("aria-labelledby") === "station-tab-usage", null, { timeout: 10_000 });
    await page.goBack();
    await page.waitForFunction(() => location.search.includes("agent=station%3Atimeline"));
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-station-panel"]')?.getAttribute("aria-labelledby") === "station-tab-timeline", null, { timeout: 10_000 });
    assert.equal(await page.getByTestId("boring-overview-title").count(), 0, "Back after reload -> station must not reopen overview");

    // Reopening after reload pushes its own overview entry again.
    await page.getByTestId("shell-v2-mock-more-trigger").click();
    await page.getByTestId("shell-v2-mock-overview").click();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible" });
    assert.equal(await page.evaluate(() => Boolean(history.state?.vsOverview)), true, "opening overview after reload sets vsOverview");
  });
});

test("w26-overview-nav item 5: overview heading shows contrasting focus-visible outline for keyboard users only", { skip, timeout: 90_000 }, async t => {
  const agents = [
    { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
  ];
  for (const skin of ["off", "final-mock"]) {
    await withApp(t, { skin, agents, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline" }, async page => {
      await page.locator("#station-tab-timeline").waitFor();
      if (skin === "off") {
        await page.locator(".shell-v2-cockpit-menu > summary").focus();
        await page.keyboard.press("Enter");
        await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Project overview", exact: true }).focus();
        await page.keyboard.press("Enter");
      } else {
        await page.getByTestId("shell-v2-mock-more-trigger").focus();
        await page.keyboard.press("Enter");
        await page.getByTestId("shell-v2-mock-overview").focus();
        await page.keyboard.press("Enter");
      }
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "boring-overview-title", null, { timeout: 3000 });
      const kb = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="boring-overview-title"]');
        const cs = getComputedStyle(el);
        const pcs = getComputedStyle(el.parentElement);
        return {
          focusVisible: el.matches(":focus-visible"),
          outlineStyle: cs.outlineStyle,
          outlineWidth: parseFloat(cs.outlineWidth),
          outlineColor: cs.outlineColor,
          parentBg: pcs.backgroundColor,
        };
      });
      assert.equal(kb.focusVisible, true, `${skin}: heading matches :focus-visible when opened by keyboard`);
      assert.notEqual(kb.outlineStyle, "none", `${skin}: heading must render a focus-visible outline`);
      assert.ok(kb.outlineWidth >= 2, `${skin}: heading outline width must be >= 2px, got ${kb.outlineWidth}`);
      assert.notEqual(kb.outlineColor, kb.parentBg, `${skin}: heading outlineColor ${kb.outlineColor} must contrast with parent bg ${kb.parentBg}`);

      // Close and reopen via mouse click: :focus-visible should be false (keyboard only).
      if (skin === "off") {
        await page.getByRole("button", { name: "Back to Cockpit", exact: true }).click();
        await page.waitForFunction(() => !document.querySelector('[data-testid="boring-overview-title"]'));
        await page.locator(".shell-v2-cockpit-menu > summary").click();
        await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Project overview", exact: true }).click();
      } else {
        await page.getByTestId("boring-overview-back-cockpit").click();
        await page.waitForFunction(() => !document.querySelector('[data-testid="boring-overview-title"]'));
        await page.getByTestId("shell-v2-mock-more-trigger").click();
        await page.getByTestId("shell-v2-mock-overview").click();
      }
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "boring-overview-title", null, { timeout: 3000 });
      const mouseVisible = await page.evaluate(() => document.querySelector('[data-testid="boring-overview-title"]').matches(":focus-visible"));
      assert.equal(mouseVisible, false, `${skin}: heading must not show :focus-visible outline when opened with mouse`);
    });
  }
});

test("idea-3579: answer notice moves to visible AnswerNoticeDock while station panel covers mounted Decide", { skip, timeout: 90_000 }, async t => {
  const agents = [
    { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
  ];
  const initial = [
    {
      id: "d-gone",
      ask: "Ship the probe build?",
      kind: "answer",
      decides: "Release gate",
      squad: "vibesquad",
      lane: "hub",
      ts: Date.now() - 1000,
      source: "log",
      structured: true,
      lean: "Yes",
      alts: [],
    },
  ];
  for (const skin of ["off", "final-mock"]) {
    await withApp(t, { skin, agents, decisions: initial, url: "/?team=vibesquad&view=decisions" }, async (page, { setDecisions }) => {
      await page.getByTestId("boring-decisions-view").waitFor();
      const input = page.locator('[data-testid="boring-decision-input-d-gone"]:visible').first();
      await input.waitFor({ timeout: 5000 });
      await input.fill("Ship it after the check");
      setDecisions([]);
      // Trigger an immediate decisions refetch by leaving Decide briefly and returning via history popstate (works in both skins).
      await page.evaluate(() => {
        document.activeElement?.blur?.();
        history.pushState(null, "", "/?team=vibesquad&focus=1");
        dispatchEvent(new PopStateEvent("popstate"));
      });
      await page.waitForFunction(() => !document.querySelector('[data-testid="boring-decisions-view"]'), null, { timeout: 5000 });
      await page.evaluate(() => {
        history.pushState(null, "", "/?team=vibesquad&view=decisions");
        dispatchEvent(new PopStateEvent("popstate"));
      });
      await page.getByTestId("boring-decisions-view").waitFor({ state: "visible", timeout: 5000 });
      await page.getByTestId("answer-notice-gone:d-gone").waitFor({ state: "visible", timeout: 8000 });
      assert.equal(await page.getByTestId("answer-notice-dock").count(), 0, `${skin}: Decide owns notice host when visible`);

      // Open Timeline station panel directly over mounted Decide.
      await page.locator("#station-tab-timeline").click();
      await page.getByTestId("shell-v2-station-panel").waitFor({ state: "visible", timeout: 5000 });
      const dock = page.getByTestId("answer-notice-dock");
      await dock.waitFor({ state: "visible", timeout: 5000 });
      const dockNotice = dock.getByTestId("answer-notice-gone:d-gone");
      const box = await dockNotice.boundingBox();
      assert.ok(box && box.height > 0, `${skin}: answer notice must be visible in dock while station covers Decide`);

      // Close the station panel (Escape) -> in skin=off, Decide is revealed and owns notice host again.
      await page.keyboard.press("Escape");
      if (skin === "off") {
        await page.waitForFunction(() => !document.querySelector('[data-testid="answer-notice-dock"]'), null, { timeout: 5000 });
        assert.equal(await page.getByTestId("answer-notice-gone:d-gone").isVisible(), true, `${skin}: notice visible back in Decide`);
      }
    });
  }
});

test("idea-3545 (3), idea-3546, idea-3560 (4): browser Coming total on clip, unique error group ids, Coming Open for Buddy lane", { skip, timeout: 90_000 }, async t => {
  const recent = new Date().toISOString();
  const agents = [
    { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
    { provider: "claude", cwd: "/workspace/project", id: "rn-art-bs", title: "Art Buddy", status: "idle", labels: { team: "vibesquad", lane: "art", role: "brainstorm" } },
    { provider: "claude", cwd: "/workspace/project", id: "rn-e1", title: "Worker E1", status: "error", updatedAt: recent, lastError: ERR_PREFIX + "endpoint alpha", labels: { team: "vibesquad", lane: "desk", role: "worker", feature: "feat-alpha-one" } },
    { provider: "claude", cwd: "/workspace/project", id: "rn-e2", title: "Worker E2", status: "error", updatedAt: recent, lastError: ERR_PREFIX + "endpoint alpha", labels: { team: "vibesquad", lane: "desk", role: "worker", feature: "feat-alpha-two" } },
    { provider: "claude", cwd: "/workspace/project", id: "rn-e3", title: "Worker E3", status: "error", updatedAt: recent, lastError: ERR_PREFIX + "endpoint beta", labels: { team: "vibesquad", lane: "desk", role: "worker", feature: "feat-beta-one" } },
    { provider: "claude", cwd: "/workspace/project", id: "rn-e4", title: "Worker E4", status: "error", updatedAt: recent, lastError: ERR_PREFIX + "endpoint beta", labels: { team: "vibesquad", lane: "desk", role: "worker", feature: "feat-beta-two" } },
  ];
  const scheduler = {
    projects: { vibesquad: { waveNumber: 1 } },
    work: [],
    laneNext: {
      "vibesquad/art": [{ id: "c1", goal: "First very long upcoming feature title that forces clipping on narrow viewports", status: "open" }],
      "vibesquad/desk": [
        { id: "c2", goal: "Second very long upcoming feature title that also contributes to clipping", status: "open" },
        { id: "c3", goal: "Third very long upcoming feature title in the queue", status: "open" },
        { id: "c4", goal: "Fourth upcoming feature title", status: "open" },
        { id: "c5", goal: "Fifth upcoming feature title", status: "open" },
      ],
    },
    promises: [],
  };
  await withApp(t, { skin: "off", agents, scheduler, viewport: { width: 700, height: 900 }, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline" }, async page => {
    const fx = page.getByTestId("feature-timeline");
    await fx.waitFor();
    // idea-3546: open both error groups and assert unique ids matching aria-controls.
    const heads = fx.locator(".fx-eg-head");
    await heads.nth(1).waitFor({ timeout: 5000 });
    const headCount = await heads.count();
    assert.equal(headCount, 2, `two distinct error groups (got ${headCount}; text=${await fx.innerText()})`);
    await heads.nth(0).click();
    await heads.nth(1).click();
    const ids = await fx.evaluate(() => {
      const h = [...document.querySelectorAll(".fx-eg-head")].map(el => el.getAttribute("aria-controls"));
      const l = [...document.querySelectorAll(".fx-eg-list")].map(el => el.id);
      return { h, l };
    });
    assert.equal(new Set(ids.h).size, 2, `aria-controls must be unique: ${JSON.stringify(ids.h)}`);
    assert.deepEqual(ids.h, ids.l, "each aria-controls matches its opened list id");

    // idea-3545 (3): clipped Coming line shows total count instead of misleading "+2 more".
    const more = fx.getByTestId("fx-coming-more");
    await more.waitFor();
    assert.equal((await more.innerText()).trim(), "· 5 total", "clipped Coming line shows total matching Coming tile");

    // idea-3560 (4): Coming row for lane with live Buddy (no live lead) still shows Open button.
    await fx.getByTestId("fx-coming-line").click();
    const artRow = fx.getByTestId("fx-coming-row").first();
    await artRow.waitFor();
    assert.equal(await artRow.getByTestId("fx-coming-open").count(), 1, "Coming Open shown for lane with live Buddy and no live lead");
  });
});

test("idea-3602: FeatureGantt KPI label reads 'features waiting on you'", { skip, timeout: 90_000 }, async t => {
  const agents = [
    { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
  ];
  await withApp(t, { skin: "final-mock", agents, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline" }, async page => {
    const kpi = page.getByTestId("fg-kpi-waiting");
    await kpi.waitFor();
    assert.match(await kpi.innerText(), /features waiting on you/i);
  });
});

test("idea-3545 (4): FeatureTimelineView interactive links and buttons are >= 44px tall at 390px and 320px", { skip, timeout: 60_000 }, async t => {
  const timelineCss = readFileSync(join(root, "src", "shellV2Timeline.css"), "utf8");
  const boardCss = readFileSync(join(root, "src", "timelineBoardView.css"), "utf8");
  const errA = ERR_PREFIX + "endpoint alpha";
  const errB = ERR_PREFIX + "endpoint beta";
  const tl = {
    known: true,
    shown: [
      row("f1", { state: "needs-owner", ask: { id: "d1", text: "Ship it?" }, laneIds: ["desk"] }),
      row("f2", { state: "errored", reason: errA, errors: [{ id: "e1", reason: errA }], onlyErrors: true, laneIds: ["desk"] }),
      row("f3", { state: "errored", reason: errA, errors: [{ id: "e2", reason: errA }], onlyErrors: true, laneIds: ["desk"] }),
      row("f4", { state: "errored", reason: errB, errors: [{ id: "e3", reason: errB }], onlyErrors: true, laneIds: ["desk"] }),
    ],
    quiet: [row("q1", { state: "idle", agentIds: [] })],
    coming: [{ key: "c1", name: "Upcoming item", source: "unit", laneId: "desk", state: "todo", awaitingOwnerOk: false }],
    approved: [],
    counts: { now: 3, needsYou: 1, coming: 1, done: 0 },
    doneWindow: "",
  };
  const markup = renderToStaticMarkup(React.createElement(FeatureTimelineView, {
    timeline: tl,
    projectId: "vibesquad",
    live: true,
    gateNote: "",
    selectedKey: "f1",
    onSelect() {},
    onAsk() {},
    onOpenAgent() {},
    onOpenDecide() {},
    laneName: id => id,
  }));
  const html = `<!doctype html><html data-vibe="boring" data-theme="dark"><head><meta charset="utf-8"><style>${boardCss}\n${timelineCss}</style></head><body style="margin:0"><div class="shell-v2-timeline">${markup}</div></body></html>`;
  for (const width of [390, 320]) {
    await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage }) => {
      const { page } = await openPage({
        defaultTimeout: 5000,
        contextOptions: { viewport: { width, height: 844 }, colorScheme: "dark" },
        url: "about:blank",
      });
      await page.setContent(html);
      const tooSmall = await page.evaluate(() => {
        const selectors = [
          ".fx .fx-linkbtn",
          ".fx .fx-btn",
          ".fx .fx-coming-line",
          ".fx .fx-quiet > button",
          ".fx .fx-eg-head",
          ".fx .fx-name",
          ".fx .fx-tile",
          ".fx .tb-detail-actions button",
          ".fx .tb-detail-x",
        ];
        const bad = [];
        let checked = 0;
        for (const sel of selectors) {
          for (const el of document.querySelectorAll(sel)) {
            checked++;
            const h = el.getBoundingClientRect().height;
            if (h < 43.9) bad.push({ sel, text: el.textContent?.trim(), h });
          }
        }
        return { checked, bad };
      });
      assert.ok(tooSmall.checked >= 10, `${width}px: expected >=10 interactive controls checked, got ${tooSmall.checked}`);
      assert.deepEqual(tooSmall.bad, [], `${width}px: expected all FeatureTimelineView controls >= 44px tall, got ${JSON.stringify(tooSmall.bad)}`);
    });
  }
});

test("skin off: Try launched from Project overview exits overview, stays open on re-click, and Escape returns to Build flow", { skip, timeout: 60_000 }, async t => {
  const agents = [
    { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
  ];
  await withApp(t, { skin: "off", agents, url: "/?team=vibesquad&focus=1" }, async page => {
    await page.locator("#station-tab-try").waitFor();
    await page.locator(".shell-v2-cockpit-menu > summary").click();
    await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Project overview", exact: true }).click();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible" });

    // Clicking Try from overview exits overview and opens the plain Try monitor.
    await page.locator("#station-tab-try").click();
    const monitor = page.getByTestId("shell-v2-try-monitor");
    await monitor.waitFor({ state: "visible" });
    assert.equal(await page.getByTestId("boring-overview-title").count(), 0, "overview exited when Try opened");
    assert.equal(await page.locator("#station-tab-try").getAttribute("aria-pressed"), "true");

    // Clicking Try again while open keeps the monitor open instead of collapsing to Build flow.
    await page.locator("#station-tab-try").click();
    assert.equal(await monitor.isVisible(), true, "re-clicking Try keeps plain monitor open");

    // Escape closes the plain monitor back to Build flow with focus on #station-tab-try.
    await page.keyboard.press("Escape");
    await monitor.waitFor({ state: "detached" });
    await page.getByRole("heading", { name: "Build flow" }).waitFor({ state: "visible" });
    assert.equal(await page.locator("#station-tab-try").evaluate(node => document.activeElement === node), true);

    // Clicking Try directly from Build flow does not open the panel when skin is off.
    await page.locator("#station-tab-try").click();
    assert.equal(await monitor.count(), 0, "Try from Build flow stays on Build flow with skin off");
    assert.equal(await page.getByRole("heading", { name: "Build flow" }).isVisible(), true);
  });
});

test("w26-overview-lows item 2: seedPromise preserves fullName for promise and proposal titles", () => {
  const longPromise = "Deliver reliable project overview navigation history handling across reloads and rapid station switches";
  const longProposal = "Consolidate pending proposal titles inside the feature timeline detail view without silent truncation";
  assert.ok(longPromise.length > 80 && longProposal.length > 80);

  for (const status of ["running", "idle", "closed"]) {
    const tl = buildFeatureTimeline({
      status: {
        projects: {},
        work: [],
        laneNext: {},
        promises: [
          { proposalId: "p-seed-prom", revision: 1, title: longPromise, project: "vibesquad", state: "active", workIds: [] },
          { proposalId: "p-seed-prop", revision: 1, title: "", project: "vibesquad", state: "active", workIds: [] },
        ],
      },
      projectId: "vibesquad",
      pending: [
        { teamId: "vibesquad", proposal: { id: "p-seed-prop", title: longProposal, lanes: [] } },
      ],
      views: [{
        team: { id: "vibesquad", lanes: [{ id: "desk", name: "Desk" }] },
        lanes: [{
          lane: { id: "desk", name: "Desk" },
          members: [
            {
              agent: { id: `w-prom-${status}`, status, labels: { "vs.promise-ref": "p-seed-prom", "vs.promise-rev": "1" }, createdAt: "2026-12-21T10:00:00Z", updatedAt: "2026-12-22T10:00:00Z", cwd: "/x" },
              kind: "worker", agentType: "implement", attention: null,
            },
            {
              agent: { id: `w-prop-${status}`, status, labels: { "vs.promise-ref": "p-seed-prop", "vs.promise-rev": "1" }, createdAt: "2026-12-21T10:00:00Z", updatedAt: "2026-12-22T10:00:00Z", cwd: "/x" },
              kind: "worker", agentType: "implement", attention: null,
            },
          ],
        }],
      }],
      now: 2_000_000_000_000,
    });
    const all = [...tl.shown, ...tl.quiet];
    const promRow = all.find(r => r.promiseIds?.includes("p-seed-prom"));
    const propRow = all.find(r => r.promiseIds?.includes("p-seed-prop"));
    assert.ok(promRow, `${status}: expected row for p-seed-prom`);
    assert.equal(promRow.fullName, longPromise, `${status}: seedPromise must preserve fullName for promise title`);
    assert.ok(propRow, `${status}: expected row for p-seed-prop`);
    assert.equal(propRow.fullName, longProposal, `${status}: seedPromise must preserve fullName for proposal title`);
  }
});

test("w26-overview-lows item 1: Forward into older overview history entry restores project and tab, and Back leaves it", { skip, timeout: 90_000 }, async t => {
  const agents = [
    { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
    { provider: "claude", cwd: "/workspace/other", id: "rn-other-lead", title: "Other Lead", status: "idle", labels: { team: "other", lane: "hub", role: "lead" } },
  ];
  // Case A: skin=off without station URL — cross-project overview + tab entries via Back/Forward.
  await withApp(t, { skin: "off", agents, url: "/?team=vibesquad&focus=1" }, async page => {
    await page.locator("#station-tab-try").waitFor();
    // Entry 1: vibesquad Build flow (no overview).
    // Entry 2: vibesquad overview (vsOverview: true).
    await page.locator(".shell-v2-cockpit-menu > summary").click();
    await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Project overview", exact: true }).click();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible" });
    // Entry 3: vibesquad Idea Inbox (?tab=inbox).
    await page.getByTestId("boring-tab-inbox").click();
    await page.waitForFunction(() => location.search.includes("tab=inbox"));
    // Entry 4: vibesquad Standup Feed (?tab=standup).
    await page.getByTestId("boring-tab-feed").click();
    await page.waitForFunction(() => location.search.includes("tab=standup"));
    // Entry 5: switch to other project (?team=other).
    await page.locator(".shell-v2-cockpit-menu > summary").click();
    await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "OtherProject", exact: true }).click();
    await page.waitForFunction(() => location.search.includes("team=other") && !location.search.includes("tab="));
    // Entry 6: other project overview (vsOverview: true).
    await page.locator(".shell-v2-cockpit-menu > summary").click();
    await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Project overview", exact: true }).click();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible" });

    // Walk back to vibesquad Build flow (Entry 1).
    for (let i = 0; i < 5; i++) await page.goBack();
    await page.waitForFunction(() => location.search.includes("team=vibesquad") && !location.search.includes("tab=") && !history.state?.vsOverview);
    assert.equal(await page.getByTestId("boring-overview-title").count(), 0, "Case A: Back to Entry 1 leaves overview");

    // Forward -> Entry 2 (vibesquad Overview tab).
    await page.goForward();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible" });
    assert.ok(page.url().includes("team=vibesquad"), `Case A Entry 2 url=${page.url()}`);
    assert.equal(await page.getByTestId("boring-tab-overview").evaluate(el => el.classList.contains("on")), true, "Case A Entry 2: Overview tab active");

    // Forward -> Entry 3 (vibesquad Idea Inbox).
    await page.goForward();
    await page.waitForFunction(() => location.search.includes("tab=inbox"));
    assert.equal(await page.getByTestId("boring-tab-inbox").evaluate(el => el.classList.contains("on")), true, "Case A Entry 3: Inbox tab active");

    // Forward -> Entry 4 (vibesquad Standup Feed).
    await page.goForward();
    await page.waitForFunction(() => location.search.includes("tab=standup"));
    assert.equal(await page.getByTestId("boring-tab-feed").evaluate(el => el.classList.contains("on")), true, "Case A Entry 4: Feed tab active");

    // Forward -> Entry 5 (other Build flow, no overview).
    await page.goForward();
    await page.waitForFunction(() => location.search.includes("team=other") && !document.querySelector('[data-testid="boring-overview-title"]'));
    assert.equal(await page.getByTestId("boring-overview-title").count(), 0, "Case A Entry 5: other Build flow has no overview");

    // Forward -> Entry 6 (other Overview).
    await page.goForward();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible" });
    assert.ok(page.url().includes("team=other"), `Case A Entry 6 url=${page.url()}`);
    assert.equal(await page.getByTestId("boring-tab-overview").evaluate(el => el.classList.contains("on")), true, "Case A Entry 6: other Overview tab active");

    // Back from Entry 6 leaves overview cleanly.
    await page.goBack();
    await page.waitForFunction(() => !document.querySelector('[data-testid="boring-overview-title"]'));
    assert.ok(page.url().includes("team=other"), "Case A: Back from Entry 6 stays on other");
  });

  // Case B: station URL (skin=final-mock and skin=off) — switching tabs inside overview and pressing Back / Forward.
  for (const skin of ["off", "final-mock"]) {
    await withApp(t, { skin, agents, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline" }, async page => {
      await page.locator("#station-tab-timeline").waitFor();
      if (skin === "off") {
        await page.locator(".shell-v2-cockpit-menu > summary").click();
        await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Project overview", exact: true }).click();
      } else {
        await page.getByTestId("shell-v2-mock-more-trigger").click();
        await page.getByTestId("shell-v2-mock-overview").click();
      }
      await page.getByTestId("boring-overview-title").waitFor({ state: "visible" });
      await page.getByTestId("boring-tab-inbox").click();
      await page.waitForFunction(() => document.querySelector('[data-testid="boring-tab-inbox"]')?.classList.contains("on"));

      // Back must leave overview even if the user switched to Idea Inbox while a station URL was active.
      await page.goBack();
      await page.waitForFunction(() => !document.querySelector('[data-testid="boring-overview-title"]'), null, { timeout: 4000 });
      assert.equal(await page.getByTestId("shell-v2-station-panel").isVisible(), true, `${skin}: Back from overview Idea Inbox returns to station panel`);

      // Forward reopens the overview entry on its Overview tab.
      await page.goForward();
      await page.getByTestId("boring-overview-title").waitFor({ state: "visible", timeout: 4000 });
      assert.equal(await page.getByTestId("boring-tab-overview").evaluate(el => el.classList.contains("on")), true, `${skin}: Forward into overview entry shows Overview tab`);
    });
  }

  // Case C: skin=off popping from a station URL to an overview ?tab=inbox entry must keep ?tab=inbox and show Idea Inbox.
  await withApp(t, { skin: "off", agents, url: "/?team=vibesquad&focus=1&tab=inbox" }, async page => {
    await page.getByTestId("boring-tab-inbox").waitFor({ state: "visible" });
    await page.evaluate(() => {
      history.pushState(null, "", "/?team=other&focus=1&agent=station%3Atimeline");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.locator("#station-tab-timeline").waitFor();
    await page.waitForFunction(() => location.search.includes("team=other") && location.search.includes("agent=station%3Atimeline"));
    await page.goBack();
    await page.waitForFunction(() => location.search.includes("team=vibesquad") && location.search.includes("tab=inbox"));
    assert.equal(await page.getByTestId("boring-tab-inbox").evaluate(el => el.classList.contains("on")), true, "Case C: Back to ?tab=inbox keeps Inbox active");
    assert.equal(page.url().includes("agent="), false, `Case C: Back to ?tab=inbox must not rewrite URL with station agent (${page.url()})`);
    await page.goForward();
    await page.waitForFunction(() => location.search.includes("team=other") && location.search.includes("agent=station%3Atimeline"));
    assert.equal(await page.getByTestId("boring-overview-title").count(), 0, "Case C: Forward leaves overview back to other station");
  });
});

test("idea-3660: send settling while a station covers mounted Decide (skin off) shows notice in visible AnswerNoticeDock", { skip, timeout: 90_000 }, async t => {
  const agents = [
    { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
  ];
  const initial = [
    {
      id: "d-cover",
      ask: "Ship while covered?",
      kind: "answer",
      decides: "Release gate",
      squad: "vibesquad",
      lane: "hub",
      ts: Date.now() - 1000,
      source: "log",
      structured: true,
      lean: "Yes",
      alts: [],
    },
  ];
  let releaseAnswer;
  const answerGate = new Promise(resolve => { releaseAnswer = resolve; });
  await withApp(t, {
    skin: "off",
    agents,
    decisions: initial,
    url: "/?team=vibesquad&view=decisions",
    answerHandler: async (r, setItems) => {
      const req = r.request().postDataJSON();
      await answerGate;
      setItems([]);
      return r.fulfill({ json: { ok: true, results: req.answers.map(a => ({ id: a.id, choice: a.choice, status: "delivered" })) } });
    },
  }, async page => {
    await page.getByTestId("boring-decisions-view").waitFor();
    const input = page.locator('[data-testid="boring-decision-input-d-cover"]:visible').first();
    await input.waitFor({ timeout: 5000 });
    await input.fill("Yes, ship it");
    await page.getByTestId("boring-decision-send-btn").click();
    await page.getByTestId("boring-decision-send-now-btn").click();

    // Cover the mounted Decide page with Timeline before the answer request settles.
    await page.locator("#station-tab-timeline").click();
    await page.getByTestId("shell-v2-station-panel").waitFor({ state: "visible", timeout: 5000 });
    releaseAnswer();

    const dock = page.getByTestId("answer-notice-dock");
    await dock.waitFor({ state: "visible", timeout: 8000 });
    const notice = dock.getByTestId("answer-notice-sent:d-cover");
    await notice.waitFor({ state: "visible", timeout: 5000 });
    const box = await notice.boundingBox();
    assert.ok(box && box.height > 0, "sent notice must be visible in AnswerNoticeDock while Timeline covers Decide");

    // Closing Timeline restores focus to Decide and moves the notice back into Decide.
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector('[data-testid="answer-notice-dock"]'), null, { timeout: 5000 });
    assert.equal(await page.getByTestId("answer-notice-sent:d-cover").isVisible(), true, "sent notice visible back in Decide");
  });
});

test("idea-3672: old look restores keyboard focus after Back/Forward and Back to Cockpit", { skip, timeout: 90_000 }, async t => {
  const agents = [
    { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
  ];
  const checkNotBody = async (page, label) => {
    await page.waitForFunction(() => document.activeElement && document.activeElement.tagName !== "BODY", null, { timeout: 3_000 }).catch(() => {});
    const active = await page.evaluate(() => ({
      tag: document.activeElement?.tagName ?? null,
      id: document.activeElement?.id ?? null,
      testId: document.activeElement?.getAttribute("data-testid") ?? null,
    }));
    assert.notEqual(active.tag, "BODY", `${label}: focus dropped to BODY (${JSON.stringify(active)})`);
    assert.notEqual(active.tag, "HTML", `${label}: focus dropped to HTML (${JSON.stringify(active)})`);
  };
  await withApp(t, { skin: "off", agents, url: "/?team=vibesquad&focus=1" }, async page => {
    await page.locator("#station-tab-try").waitFor();
    // Open Project overview -> Idea Inbox -> Standup Feed.
    await page.locator(".shell-v2-cockpit-menu > summary").click();
    await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Project overview", exact: true }).click();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible" });
    await checkNotBody(page, "after opening overview");

    // Click Back to Cockpit (double-click pattern): button unmounts, focus must NOT drop to BODY.
    await page.getByRole("button", { name: "Back to Cockpit", exact: true }).dblclick();
    await page.waitForFunction(() => !document.querySelector('[data-testid="boring-overview-title"]'), null, { timeout: 4000 });
    await checkNotBody(page, "after double-clicking Back to Cockpit");

    // Reopen overview, switch sub-tabs, then exercise browser Back and Forward.
    await page.locator(".shell-v2-cockpit-menu > summary").click();
    await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Project overview", exact: true }).click();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible" });
    await page.getByTestId("boring-tab-inbox").click();
    await page.waitForFunction(() => location.search.includes("tab=inbox"));

    await page.goBack();
    await page.waitForFunction(() => !location.search.includes("tab=inbox"));
    await checkNotBody(page, "after Back from Idea Inbox to Overview");

    await page.goBack();
    await page.waitForFunction(() => !document.querySelector('[data-testid="boring-overview-title"]'));
    await checkNotBody(page, "after Back from Overview to Build flow");

    await page.goForward();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible" });
    await checkNotBody(page, "after Forward to Overview");
  });
});

test("idea-3568: dead .shell-v2-track CSS and exploring-lane cleanup are removed", () => {
  const boringCss = readFileSync(new URL("../src/boring.css", import.meta.url), "utf8");
  const shellV2 = readFileSync(new URL("../src/BoringShellV2.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(boringCss, /\.shell-v2-track\b/, "no dead .shell-v2-track CSS in src/boring.css");
  assert.doesNotMatch(shellV2, /parseExploringLaneKey|laneRowGone/, "no unused exploring-lane selection code in src/BoringShellV2.tsx");
});

test("idea-3839 (1): opening Try or a station from Project overview leaves no duplicate history entry", { skip, timeout: 90_000 }, async t => {
  const agents = [
    { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
  ];
  const openOverview = async (page, skin) => {
    if (skin === "off") {
      await page.locator(".shell-v2-cockpit-menu > summary").click();
      await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Project overview", exact: true }).click();
    } else {
      await page.getByTestId("shell-v2-mock-more-trigger").click();
      await page.getByTestId("shell-v2-mock-overview").click();
    }
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible" });
  };

  // Skin on: timeline -> overview -> usage -> Back returns to overview -> Back returns to timeline (no dead press).
  await withApp(t, { skin: "final-mock", agents, url: "/?team=vibesquad&agent=station%3Atimeline" }, async page => {
    await page.locator("#station-tab-timeline").waitFor();
    await openOverview(page, "final-mock");
    await page.locator("#station-tab-usage").click();
    await page.waitForFunction(() => location.search.includes("agent=station%3Ausage"));
    assert.equal(await page.getByTestId("boring-overview-title").count(), 0);

    await page.goBack();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible", timeout: 4000 });
    assert.ok(page.url().includes("agent=station%3Atimeline"), `Back from Usage lands on Overview (${page.url()})`);

    await page.goBack();
    await page.waitForFunction(() => !document.querySelector('[data-testid="boring-overview-title"]'), null, { timeout: 4000 });
    assert.ok(page.url().includes("agent=station%3Atimeline"), `Second Back leaves Overview back to Timeline (${page.url()})`);

    await page.goForward();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible", timeout: 4000 });
    await page.goForward();
    await page.waitForFunction(() => location.search.includes("agent=station%3Ausage"), null, { timeout: 4000 });
    assert.equal(await page.getByTestId("boring-overview-title").count(), 0);
  });

  // Skin on: clicking the same station already in the URL pops the overview entry instead of duplicating it.
  await withApp(t, { skin: "final-mock", agents, url: "/?team=other" }, async page => {
    await page.locator("#station-tab-timeline").waitFor();
    await page.evaluate(() => {
      history.pushState(null, "", "/?team=vibesquad&agent=station%3Atimeline");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.waitForFunction(() => location.search.includes("team=vibesquad") && location.search.includes("agent=station%3Atimeline"));
    await openOverview(page, "final-mock");
    await page.locator("#station-tab-timeline").click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="boring-overview-title"]') && !history.state?.vsOverview, null, { timeout: 4000 });
    await page.goBack();
    await page.waitForFunction(() => location.search.includes("team=other"), null, { timeout: 4000 });
    assert.ok(page.url().includes("team=other"), `Back after same-station exit leaves vibesquad without a dead press (${page.url()})`);
  });

  // Skin on: ?team=vibesquad (no agent) -> overview -> Timeline -> Back lands on overview, not a duplicate Timeline.
  await withApp(t, { skin: "final-mock", agents, url: "/?team=vibesquad" }, async page => {
    await page.locator("#station-tab-timeline").waitFor();
    await openOverview(page, "final-mock");
    await page.locator("#station-tab-timeline").click();
    await page.waitForFunction(() => location.search.includes("agent=station%3Atimeline"));
    await page.goBack();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible", timeout: 4000 });
    await page.goBack();
    await page.waitForFunction(() => !document.querySelector('[data-testid="boring-overview-title"]'), null, { timeout: 4000 });
    assert.equal(new URL(page.url()).search, "?team=vibesquad");
  });

  // Skin off: opening Try or Usage from overview pops the overview entry so Back goes straight to the prior entry.
  for (const tabId of ["try", "usage"]) {
    await withApp(t, { skin: "off", agents, url: "/?team=other" }, async page => {
      await page.locator("#station-tab-try").waitFor();
      await page.evaluate(() => {
        history.pushState(null, "", "/?team=vibesquad");
        dispatchEvent(new PopStateEvent("popstate"));
      });
      await page.waitForFunction(() => location.search.includes("team=vibesquad"));
      await openOverview(page, "off");
      await page.locator(`#station-tab-${tabId}`).click();
      await page.waitForFunction(() => !document.querySelector('[data-testid="boring-overview-title"]') && !history.state?.vsOverview, null, { timeout: 4000 });
      await page.getByTestId(tabId === "try" ? "shell-v2-try-monitor" : "shell-v2-station-panel").waitFor({ state: "visible" });
      await page.goBack();
      await page.waitForFunction(() => location.search.includes("team=other"), null, { timeout: 4000 });
      assert.ok(page.url().includes("team=other"), `skin=off ${tabId}: Back leaves vibesquad with no dead overview entry (${page.url()})`);
    });
  }
});

test("idea-3839 (2): skin on Overview > Idea Inbox > Timeline > Back returns to overview Idea Inbox tab (and survives reload)", { skip, timeout: 90_000 }, async t => {
  const agents = [
    { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
  ];
  await withApp(t, { skin: "final-mock", agents, url: "/?team=vibesquad" }, async page => {
    await page.locator("#station-tab-timeline").waitFor();
    await page.getByTestId("shell-v2-mock-more-trigger").click();
    await page.getByTestId("shell-v2-mock-overview").click();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible" });

    await page.getByTestId("boring-tab-inbox").click();
    await page.waitForFunction(() => location.search.includes("tab=inbox") && Boolean(history.state?.vsOverview));

    await page.locator("#station-tab-timeline").click();
    await page.waitForFunction(() => location.search.includes("agent=station%3Atimeline") && !document.querySelector('[data-testid="boring-overview-title"]'));

    await page.goBack();
    await page.waitForFunction(() => location.search.includes("tab=inbox") && Boolean(document.querySelector('[data-testid="boring-tab-inbox"]')?.classList.contains("on")), null, { timeout: 4000 });
    assert.equal(await page.getByTestId("boring-overview-title").isVisible(), true, "Back lands on overview");
    assert.equal(await page.getByTestId("station-inbox-body").count(), 0, "Back must not rewrite ?tab=inbox onto Inbox station");
    assert.equal(await page.evaluate(() => Boolean(history.state?.vsOverview)), true, "vsOverview preserved on Idea Inbox entry");

    // Reload on overview's Idea Inbox tab keeps the tab and vsOverview flag across a subsequent Timeline -> Back.
    await page.reload();
    await page.getByTestId("boring-tab-inbox").waitFor({ state: "visible" });
    assert.equal(await page.getByTestId("station-inbox-body").count(), 0, "reload keeps overview Idea Inbox tab");
    assert.equal(await page.evaluate(() => Boolean(history.state?.vsOverview)), true, "reload preserves vsOverview on ?tab=inbox");

    await page.locator("#station-tab-timeline").click();
    await page.waitForFunction(() => location.search.includes("agent=station%3Atimeline"));
    await page.goBack();
    await page.waitForFunction(() => location.search.includes("tab=inbox") && Boolean(document.querySelector('[data-testid="boring-tab-inbox"]')?.classList.contains("on")), null, { timeout: 4000 });
    assert.equal(await page.getByTestId("station-inbox-body").count(), 0, "Back after reload still returns to overview Idea Inbox tab");

    // Back from Idea Inbox returns to Overview tab; Back again returns to ?team=vibesquad.
    await page.goBack();
    await page.waitForFunction(() => !location.search.includes("tab=inbox") && Boolean(document.querySelector('[data-testid="boring-tab-overview"]')?.classList.contains("on")), null, { timeout: 4000 });
    await page.goBack();
    await page.waitForFunction(() => !document.querySelector('[data-testid="boring-overview-title"]'), null, { timeout: 4000 });
    assert.equal(new URL(page.url()).search, "?team=vibesquad");

    // Forward steps cleanly back through Overview -> Idea Inbox -> Timeline.
    await page.goForward();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible", timeout: 4000 });
    await page.goForward();
    await page.waitForFunction(() => location.search.includes("tab=inbox") && Boolean(document.querySelector('[data-testid="boring-tab-inbox"]')?.classList.contains("on")), null, { timeout: 4000 });
    await page.goForward();
    await page.waitForFunction(() => location.search.includes("agent=station%3Atimeline") && !document.querySelector('[data-testid="boring-overview-title"]'), null, { timeout: 4000 });
  });
});

test("idea-3839 (3): skin off reloading with a live chat open keeps ?agent= in the address", { skip, timeout: 60_000 }, async t => {
  const agents = [
    { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
    { provider: "claude", cwd: "/workspace/project", id: "rn-art-buddy", title: "Art Buddy", status: "idle", labels: { team: "vibesquad", lane: "art", role: "brainstorm" } },
  ];
  await withApp(t, { skin: "off", agents, url: "/?team=vibesquad&agent=rn-art-buddy" }, async page => {
    await page.getByTestId("boring-chat-column").waitFor({ state: "visible" });
    assert.ok(page.url().includes("agent=rn-art-buddy"), `initial URL keeps agent (${page.url()})`);
    await page.reload();
    await page.getByTestId("boring-chat-column").waitFor({ state: "visible" });
    await page.waitForTimeout(200);
    assert.ok(page.url().includes("agent=rn-art-buddy"), `reloaded URL keeps agent (${page.url()})`);
  });
});
