import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { CALM_TIMELINE_KEY, CALM_TIMELINE_OFF } from "../src/timelineCalmSwitch.ts";
const CALM_OFF_INIT = `localStorage.setItem(${JSON.stringify(CALM_TIMELINE_KEY)},${JSON.stringify(CALM_TIMELINE_OFF)});`;

// H1 (hub113): ShellV2Timeline must resolve the Hold card target from the view the owner is actually looking at.
// With Waves saved (vs.timeline.view.v2="waves") and final-mock skin on, selecting `tile-sizing` in the Gantt must
// move Hold card from `quiet-fold-rule` to `tile-sizing`, and clicking Hold card must POST w-tile to /scheduler/hold.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const AGENTS = [
  { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
  { provider: "claude", cwd: "/workspace/project", id: "rn-desklead", title: "Desk lead", status: "idle", labels: { team: "vibesquad", lane: "desk", role: "lead" } },
  { provider: "claude", cwd: "/workspace/project", id: "rn-run1", title: "Desk1 · quiet-fold-rule", status: "running", labels: { team: "vibesquad", lane: "desk", role: "worker", job: "quiet-fold-rule" } },
  { provider: "claude", cwd: "/workspace/project", id: "rn-run2", title: "Desk2 · tile-sizing", status: "running", labels: { team: "vibesquad", lane: "desk", role: "worker", job: "tile-sizing" } },
];
const PROMISE_IDLE_AGENT = { provider: "claude", cwd: "/workspace/project", id: "rn-idle-p", title: "Art1 · Idle promise", status: "idle", labels: { team: "vibesquad", lane: "art", role: "worker", profile: "Implement", "vs.promise-ref": "proposal:prop-idle" } };
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "desk", name: "Desk Redesign" }, { id: "art", name: "Art direction" }] }];
const WORK = [
  { workId: "w-quiet", project: "vibesquad", lane: "desk", state: "active", nextAction: "quiet-fold-rule", dispatch: { attempts: [{ agentId: "rn-run1" }] } },
  { workId: "w-tile", project: "vibesquad", lane: "desk", state: "active", nextAction: "tile-sizing", dispatch: { attempts: [{ agentId: "rn-run2" }] } },
  { workId: "w-palette", project: "vibesquad", lane: "art", state: "queued", nextAction: "Palette swap" },
];
const PROMISES = [
  { project: "vibesquad", lane: "art", proposalId: "prop-idle", title: "Idle promise", state: "in-progress", workIds: [] },
];

async function waitForHold(holds, count, timeoutMs = 5000) {
  const start = Date.now();
  while (holds.length < count && Date.now() - start < timeoutMs) await new Promise(r => setTimeout(r, 25));
}

async function visit(t, { init = "", work = WORK, promises = [], laneNext = {}, laneFeatureUnits = {}, agents = AGENTS }, body) {
  const holds = [];
  const unholds = [];
  const state = { status: { projects: { vibesquad: { waveNumber: 1, held: false } }, work: structuredClone(work), laneNext, laneFeatureUnits, promises } };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      defaultTimeout: 8000,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.theme","dark");localStorage.setItem("vs.skin","off");localStorage.setItem("vs.timeline.promiseView.v2","timeline");${init}
        window.EventSource = class { constructor(){ setTimeout(()=>{this.onopen&&this.onopen(); this.onmessage({data:JSON.stringify({kind:"connected"})}); this.onmessage({data:JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})});},50);} close(){} addEventListener(){} };`,
      routeHandlers: [
        [url => new URL(url).pathname.startsWith("/api/") || new URL(url).pathname.startsWith("/__vibesquad/"), r => {
          const u = new URL(r.request().url());
          if (u.pathname.endsWith("/scheduler/hold") && r.request().method() === "POST") {
            const payload = r.request().postDataJSON?.() ?? JSON.parse(r.request().postData() || "{}");
            holds.push(payload);
            if (payload.workId) {
              const item = state.status.work.find(w => w.workId === payload.workId);
              if (item) item.state = "held";
            } else if (payload.project && state.status.projects[payload.project]) {
              state.status.projects[payload.project].held = true;
            }
            return r.fulfill({ json: { ok: true } });
          }
          if (u.pathname.endsWith("/scheduler/unhold") && r.request().method() === "POST") {
            const payload = r.request().postDataJSON?.() ?? JSON.parse(r.request().postData() || "{}");
            unholds.push(payload);
            if (payload.workId) {
              const item = state.status.work.find(w => w.workId === payload.workId);
              if (item) item.state = "active";
            } else if (payload.project && state.status.projects[payload.project]) {
              state.status.projects[payload.project].held = false;
            }
            return r.fulfill({ json: { ok: true } });
          }
          if (r.request().method() !== "GET" && r.request().method() !== "HEAD") return r.fulfill({ status: 405, json: { error: "unexpected write" } });
          if (u.pathname.endsWith("/api/teams")) return r.fulfill({ json: { teams, folders: [] } });
          if (u.pathname.endsWith("/__vibesquad/first-run/status")) return r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } });
          if (u.pathname.endsWith("/__vibesquad/health")) return r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } });
          if (u.pathname.endsWith("/__vibesquad/runner/status")) return r.fulfill({ json: { enabled: true } });
          if (u.pathname.endsWith("/scheduler/status")) return r.fulfill({ json: state.status });
          if (u.pathname.endsWith("/proposals/stages")) return r.fulfill({ json: { ok: true, stages: {} } });
          if (u.pathname.endsWith("/proposals/find")) return r.fulfill({ json: { ok: true, items: [] } });
          if (u.pathname.endsWith("/inbox")) return r.fulfill({ json: { ok: true, cards: [] } });
          if (u.pathname.endsWith("/bugs/hits")) return r.fulfill({ json: { ok: true, hits: [], more: 0 } });
          if (u.pathname.endsWith("/decisions")) return r.fulfill({ json: { items: [] } });
          if (u.pathname.endsWith("/leave")) return r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: true }] } });
          if (u.pathname.endsWith("/return")) return r.fulfill({ json: { projects: [] } });
          if (u.pathname.endsWith("/log")) return r.fulfill({ json: [] });
          if (u.pathname.endsWith("/__vibesquad/timeline-promises")) return r.fulfill({ json: { promises: [] } });
          return r.fulfill({ json: { ok: true } });
        }],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`,
    });
    await body(page, holds, state, unholds);
  });
}

test("H1: with Waves saved and final-mock skin on, selecting tile-sizing in Gantt holds w-tile", { skip, timeout: 90_000 }, async t => {
  await visit(t, { init: `localStorage.setItem("vs.timeline.view.v2","waves");localStorage.setItem("vs.timeline.promiseView.v2","timeline");localStorage.setItem("vs.skin","final-mock");${CALM_OFF_INIT}` }, async (page, holds) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    const tileRow = gantt.locator('.fg-row[data-feature="single:work:w-tile"]');
    await tileRow.waitFor();

    const holdTrigger = page.getByTestId("shell-v2-hold-all");
    const name = page.getByTestId("shell-v2-hold-card-name");
    await holdTrigger.click();
    await name.waitFor();
    const before = await name.innerText();
    assert.match(before, /Quiet fold rule/, `initial auto-selected card should show Timeline title Quiet fold rule, got: ${before}`);
    assert.doesNotMatch(await page.getByTestId("shell-v2-hold-menu").innerText(), /\blane\b/i, "mock popover must not print the word 'lane'");
    assert.match(await page.getByTestId("shell-v2-hold-all-choice").innerText(), /Hold the whole project: Project/);
    await holdTrigger.click();

    await tileRow.click();
    await holdTrigger.click();
    await page.waitForFunction(() => /Tile sizing/.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""), null, { timeout: 5000 });
    const holdCard = page.getByTestId("shell-v2-hold-card");
    assert.equal(await holdCard.isDisabled(), false);
    assert.equal(await holdCard.getAttribute("aria-label"), "Hold this feature: Tile sizing");
    assert.match(await holdCard.innerText(), /Hold this feature:\s*Tile sizing/);
    await holdCard.click();
    assert.equal(holds.length, 0, "single click must open confirmation, not hold immediately");
    const confirm = page.getByTestId("shell-v2-hold-confirm");
    await confirm.waitFor();
    assert.match(await confirm.innerText(), /Hold this feature: Tile sizing/);
    await page.getByTestId("shell-v2-hold-yes").click();

    await waitForHold(holds, 1);
    assert.equal(holds.length, 1, "expected exactly one /scheduler/hold request");
    assert.equal(holds[0].workId, "w-tile", `expected Hold card to hold w-tile, got ${JSON.stringify(holds[0])}`);
  });
});

test("H1 (skin off): Waves pick does not override a later Features pick", { skip, timeout: 90_000 }, async t => {
  await visit(t, { init: 'localStorage.setItem("vs.timeline.view.v2","waves");localStorage.setItem("vs.timeline.promiseView.v2","waves");' }, async (page, holds) => {
    const quietCard = page.locator('[data-timeline-card="work:w-quiet"]').first();
    await quietCard.waitFor();
    await quietCard.click();

    const menu = page.locator(".shell-v2-cockpit-menu > summary");
    const name = page.getByTestId("shell-v2-hold-card-name");
    await menu.click();
    await page.waitForFunction(() => /quiet-fold-rule/.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""));
    await menu.click();

    await page.getByTestId("pv-other-views-btn").click();
    await page.getByTestId("pv-switch-features").click();
    const fx = page.getByTestId("feature-timeline");
    await fx.waitFor();
    await fx.locator('.fx-row[data-feature="work:w-tile"] .fx-name').click();

    await menu.click();
    await page.waitForFunction(() => /tile-sizing/.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""), null, { timeout: 5000 });
    await page.getByTestId("shell-v2-hold-card").click();

    await waitForHold(holds, 1);
    assert.equal(holds.length, 1);
    assert.equal(holds[0].workId, "w-tile", `expected Hold card to hold w-tile after switching Waves -> Features, got ${JSON.stringify(holds[0])}`);
  });
});

test("H1 (skin off): Waves pick does not override a later Board pick", { skip, timeout: 90_000 }, async t => {
  await visit(t, { init: 'localStorage.setItem("vs.timeline.view.v2","waves");localStorage.setItem("vs.timeline.promiseView.v2","waves");' }, async (page, holds) => {
    const quietCard = page.locator('[data-timeline-card="work:w-quiet"]').first();
    await quietCard.waitFor();
    await quietCard.click();

    await page.getByTestId("pv-other-views-btn").click();
    await page.getByTestId("pv-switch-board").click();
    const board = page.getByTestId("timeline-board");
    await board.waitFor();
    await board.locator('[data-item="work:w-palette"]').click();

    const menu = page.locator(".shell-v2-cockpit-menu > summary");
    await menu.click();
    await page.waitForFunction(() => /Palette swap/.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""), null, { timeout: 5000 });
    await page.getByTestId("shell-v2-hold-card").click();

    await waitForHold(holds, 1);
    assert.equal(holds.length, 1);
    assert.equal(holds[0].workId, "w-palette", `expected Hold card to hold w-palette after switching Waves -> Board, got ${JSON.stringify(holds[0])}`);
  });
});

test("hub114 (final-mock): picking a row with no scheduled card clears Hold target and shows Timeline chart hint", { skip, timeout: 90_000 }, async t => {
  await visit(t, { init: `localStorage.setItem("vs.skin","final-mock");${CALM_OFF_INIT}`, promises: PROMISES, agents: [...AGENTS, PROMISE_IDLE_AGENT] }, async (page, holds) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    const tileRow = gantt.locator('.fg-row[data-feature="single:work:w-tile"]');
    const idleRow = gantt.locator('.fg-row[data-feature="promise:prop-idle"]');
    await tileRow.waitFor();
    await idleRow.waitFor();

    // Pick a scheduled card first.
    await tileRow.click();
    const holdTrigger = page.getByTestId("shell-v2-hold-all");
    const holdCard = page.getByTestId("shell-v2-hold-card");
    await holdTrigger.click();
    await page.waitForFunction(() => /Tile sizing/.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""), null, { timeout: 5000 });
    assert.equal(await holdCard.isDisabled(), false);
    await holdTrigger.click();

    // Now pick a row with NO scheduled card: Hold card must clear and disable (not target w-tile).
    await idleRow.click();
    await holdTrigger.click();
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="shell-v2-hold-card"]');
      return btn instanceof HTMLButtonElement && btn.disabled;
    }, null, { timeout: 5000 });
    assert.equal(await holdCard.isDisabled(), true, "Hold card must be disabled after picking a row with no scheduled card");
    const hint = (await holdCard.getAttribute("title")) ?? "";
    assert.match(hint, /Timeline chart/, `expected disabled Hold hint to name Timeline chart, got: ${hint}`);
    assert.match(await page.getByTestId("shell-v2-hold-card-hint").innerText(), /Timeline chart/, "visible hint must name Timeline chart");
    assert.doesNotMatch((await holdCard.getAttribute("aria-label")) ?? "", /Tile sizing|tile-sizing/);
    assert.equal(holds.length, 0, "must not POST w-tile or any other card");
  });
});

test("hub114 (final-mock): deselecting a picked card clears Hold target", { skip, timeout: 90_000 }, async t => {
  await visit(t, { init: `localStorage.setItem("vs.skin","final-mock");${CALM_OFF_INIT}` }, async (page, holds) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    const tileRow = gantt.locator('.fg-row[data-feature="single:work:w-tile"]');
    await tileRow.waitFor();

    await tileRow.click();
    const holdTrigger = page.getByTestId("shell-v2-hold-all");
    const holdCard = page.getByTestId("shell-v2-hold-card");
    await holdTrigger.click();
    await page.waitForFunction(() => /Tile sizing/.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""), null, { timeout: 5000 });
    assert.equal(await holdCard.isDisabled(), false);
    await holdTrigger.click();

    // Click the same row again to deselect.
    await tileRow.click();
    await holdTrigger.click();
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="shell-v2-hold-card"]');
      return btn instanceof HTMLButtonElement && btn.disabled;
    }, null, { timeout: 5000 });
    assert.equal(await holdCard.isDisabled(), true, "Hold card must be disabled after deselecting");
    assert.equal(holds.length, 0);
  });
});

test("hub114 (final-mock): background refresh keeps selected card target when still present", { skip, timeout: 90_000 }, async t => {
  await visit(t, { init: `localStorage.setItem("vs.skin","final-mock");${CALM_OFF_INIT}` }, async (page, holds) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    await gantt.locator('.fg-row[data-feature="single:work:w-tile"]').click();

    const holdTrigger = page.getByTestId("shell-v2-hold-all");
    await holdTrigger.click();
    await page.waitForFunction(() => /Tile sizing/.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""), null, { timeout: 5000 });
    await holdTrigger.click();

    // Trigger a scheduler refresh where w-tile is still present.
    await page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));
    await new Promise(r => setTimeout(r, 200));

    await holdTrigger.click();
    const holdCard = page.getByTestId("shell-v2-hold-card");
    assert.equal(await holdCard.isDisabled(), false, "background refresh must not clear a valid selected card");
    assert.equal(await holdCard.getAttribute("aria-label"), "Hold this feature: Tile sizing");
    await holdCard.click();
    assert.equal(holds.length, 0, "single click must ask first");
    await page.getByTestId("shell-v2-hold-confirm").waitFor();
    await page.getByTestId("shell-v2-hold-yes").click();
    await waitForHold(holds, 1);
    assert.equal(holds.length, 1);
    assert.equal(holds[0].workId, "w-tile");
  });
});

test("hub132 (final-mock): lift single held feature, hold & lift lane, Escape returns focus to Hold", { skip, timeout: 90_000 }, async t => {
  await visit(t, { init: `localStorage.setItem("vs.skin","final-mock");${CALM_OFF_INIT}` }, async (page, holds, _state, unholds) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    const tileRow = gantt.locator('.fg-row[data-feature="single:work:w-tile"]');
    await tileRow.waitFor();
    await tileRow.click();

    const holdTrigger = page.getByTestId("shell-v2-hold-all");
    // Open popover, confirm Escape returns focus to Hold trigger.
    await holdTrigger.click();
    await page.getByTestId("shell-v2-hold-menu").waitFor();
    await page.keyboard.press("Escape");
    await page.getByTestId("shell-v2-hold-menu").waitFor({ state: "detached" });
    assert.equal(await holdTrigger.evaluate(el => el === document.activeElement), true, "Escape on Hold popover must focus Hold trigger");

    // Hold single feature via confirm step, then lift it while project is NOT held.
    await holdTrigger.click();
    await page.getByTestId("shell-v2-hold-card").click();
    await page.getByTestId("shell-v2-hold-confirm").waitFor();
    // Escape on confirm returns to menu and focuses choice button; second Escape returns focus to Hold trigger.
    await page.keyboard.press("Escape");
    await page.getByTestId("shell-v2-hold-confirm").waitFor({ state: "detached" });
    assert.equal(await page.getByTestId("shell-v2-hold-card").evaluate(el => el === document.activeElement), true, "Escape on confirm returns focus to choice");
    await page.keyboard.press("Escape");
    await page.getByTestId("shell-v2-hold-menu").waitFor({ state: "detached" });
    assert.equal(await holdTrigger.evaluate(el => el === document.activeElement), true);

    await holdTrigger.click();
    await page.getByTestId("shell-v2-hold-card").click();
    await page.getByTestId("shell-v2-hold-yes").click();
    await waitForHold(holds, 1);
    assert.equal(holds[0].workId, "w-tile");

    await holdTrigger.click();
    await page.locator('[data-testid="shell-v2-hold-card"][data-held="true"]').waitFor();
    assert.match(await page.getByTestId("shell-v2-hold-card").innerText(), /Resume this feature:\s*Tile sizing/);
    assert.equal(await page.getByTestId("shell-v2-hold-card").getAttribute("aria-label"), "Resume this feature: Tile sizing");
    await page.getByTestId("shell-v2-hold-card").click();
    assert.match(await page.getByTestId("shell-v2-lift-confirm").innerText(), /Resume this feature: Tile sizing/);
    assert.doesNotMatch(await page.getByTestId("shell-v2-lift-confirm").innerText(), /\blane\b/i);
    await page.getByTestId("shell-v2-lift-yes").click();
    await waitForHold(unholds, 1);
    assert.equal(unholds[0].workId, "w-tile");

    // Hold lane (desk: w-quiet + w-tile), then lift lane.
    await holdTrigger.click();
    const holdLane = page.getByTestId("shell-v2-hold-lane");
    assert.match(await holdLane.innerText(), /Hold everything in Desk Redesign/);
    assert.equal(await holdLane.getAttribute("aria-label"), "Hold everything in Desk Redesign");
    assert.doesNotMatch(await page.getByTestId("shell-v2-hold-menu").innerText(), /\blane\b/i);
    await holdLane.click();
    assert.match(await page.getByTestId("shell-v2-hold-confirm").innerText(), /Hold everything in Desk Redesign/);
    assert.doesNotMatch(await page.getByTestId("shell-v2-hold-confirm").innerText(), /\blane\b/i);
    await page.getByTestId("shell-v2-hold-yes").click();
    await waitForHold(holds, 3);
    assert.deepEqual(holds.slice(1).map(h => h.workId).sort(), ["w-quiet", "w-tile"]);

    await holdTrigger.click();
    await page.locator('[data-testid="shell-v2-hold-lane"][data-held="true"]').waitFor();
    assert.match(await page.getByTestId("shell-v2-hold-lane").innerText(), /Resume everything in Desk Redesign/);
    assert.equal(await page.getByTestId("shell-v2-hold-lane").getAttribute("aria-label"), "Resume everything in Desk Redesign");
    await page.getByTestId("shell-v2-hold-lane").click();
    assert.match(await page.getByTestId("shell-v2-lift-confirm").innerText(), /Resume everything in Desk Redesign/);
    assert.doesNotMatch(await page.getByTestId("shell-v2-lift-confirm").innerText(), /\blane\b/i);
    await page.getByTestId("shell-v2-lift-yes").click();
    await waitForHold(unholds, 3);
    assert.deepEqual(unholds.slice(1).map(h => h.workId).sort(), ["w-quiet", "w-tile"]);
  });
});

test("hub114 (skin off): switching from Waves with a picked card to Board clears Hold target", { skip, timeout: 90_000 }, async t => {
  await visit(t, { init: 'localStorage.setItem("vs.timeline.view.v2","waves");localStorage.setItem("vs.timeline.promiseView.v2","waves");' }, async (page, holds) => {
    const quietCard = page.locator('[data-timeline-card="work:w-quiet"]').first();
    await quietCard.waitFor();
    await quietCard.click();

    const menu = page.locator(".shell-v2-cockpit-menu > summary");
    const holdCard = page.getByTestId("shell-v2-hold-card");
    await menu.click();
    await page.waitForFunction(() => /quiet-fold-rule/.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""));
    await menu.click();

    await page.getByTestId("pv-other-views-btn").click();
    await page.getByTestId("pv-switch-board").click();
    await page.getByTestId("timeline-board").waitFor();

    await menu.click();
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="shell-v2-hold-card"]');
      return btn instanceof HTMLButtonElement && btn.disabled;
    }, null, { timeout: 5000 });
    assert.equal(await holdCard.isDisabled(), true, "Hold card must clear when switching to a view with no pick");
    assert.equal(holds.length, 0);
  });
});

test("Timeline pieces: opening a feature picks none of them, and Hold acts only on the piece picked", { skip, timeout: 90_000 }, async t => {
  const label = { feature: "New look" };
  const agents = AGENTS.map(a => a.id === "rn-run1" || a.id === "rn-run2" ? { ...a, labels: { ...a.labels, ...label, profile: "Implement" } } : a)
    .concat({ provider: "claude", cwd: "/home/u/.vibesquad/worktrees/vibesquad/loose-unit", id: "rn-run3", title: "Desk3 · Loose piece", status: "running", labels: { team: "vibesquad", lane: "desk", role: "worker", profile: "Implement", job: "Loose piece", ...label } });
  await visit(t, { init: 'localStorage.setItem("vs.skin","final-mock");', agents }, async (page, holds) => {
    const gantt = page.getByTestId("feature-gantt");
    const row = gantt.locator(".fg-row", { hasText: "New look" });
    // Rows show before the status is in, and the first feature opens itself only once it is: pressing earlier would close it again.
    await page.waitForFunction(() => /in \d+ feature/.test(document.querySelector('[data-testid="fg-asof"]')?.textContent ?? "")
      && [...document.querySelectorAll(".fg-row")].some(r => /New look/.test(r.textContent ?? "") && r.querySelectorAll(".fg-seg").length === 3));
    if (await row.getAttribute("aria-expanded") !== "true") await row.click();
    await gantt.locator('.fg-row[aria-expanded="true"]', { hasText: "New look" }).waitFor();
    const pieces = gantt.getByTestId("fg-piece");
    assert.equal(await pieces.count(), 3);
    assert.equal(await gantt.locator('.fg-piece[aria-pressed="true"]').count(), 0);
    const trigger = page.getByTestId("shell-v2-hold-all");
    const holdCard = page.getByTestId("shell-v2-hold-card");

    // A piece with no work item of its own must not offer a sister's.
    await pieces.filter({ hasText: "New look" }).click();
    await trigger.click();
    await page.getByTestId("shell-v2-hold-menu").waitFor();
    assert.ok(!await holdCard.count() || await holdCard.isDisabled(), "nothing to hold for this piece");
    await trigger.click();

    await pieces.filter({ hasText: /tile.sizing/i }).click();
    assert.equal(await gantt.locator('.fg-piece[aria-pressed="true"]').count(), 1);
    await trigger.click();
    await page.waitForFunction(() => /tile.sizing/i.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""), null, { timeout: 5000 });
    await holdCard.click();
    await page.getByTestId("shell-v2-hold-yes").click();
    await waitForHold(holds, 1);
    assert.deepEqual(holds.map(h => h.workId), ["w-tile"]);
  });
});

test("hub134 (final-mock): Timeline -> pick -> Decide (feature hold disabled) -> Timeline tab -> pick -> Hold sends right workId (two trips)", { skip, timeout: 90_000 }, async t => {
  const decisions = [
    { id: "dec-1", squad: "vibesquad", lane: "desk", ask: "Ship tile sizing?", kind: "yesno", decides: "Unblocks preview", lean: "Yes", alts: ["Yes", "No"], ts: Date.now() - 60_000 },
  ];
  await visit(t, { init: `localStorage.setItem("vs.skin","final-mock");${CALM_OFF_INIT}` }, async (page, holds) => {
    await page.route("**/__vibesquad/decisions", r => r.fulfill({ json: { items: decisions } }));

    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    const tileRow = gantt.locator('.fg-row[data-feature="single:work:w-tile"]');
    const quietRow = gantt.locator('.fg-row[data-feature="single:work:w-quiet"]');
    const holdTrigger = page.getByTestId("shell-v2-hold-all");
    const holdMenu = page.getByTestId("shell-v2-hold-menu");
    const holdCard = holdMenu.getByTestId("shell-v2-hold-card");
    const decideBtn = page.getByTestId("shell-v2-decide-open");
    const timelineTab = page.locator("#station-tab-timeline");

    // Trip 1: Timeline -> pick w-tile -> Decide (feature hold not offered) -> Timeline tab -> pick w-tile -> Hold sends w-tile
    await tileRow.waitFor();
    await tileRow.click();
    await holdTrigger.click();
    await page.waitForFunction(() => /Tile sizing/.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""), null, { timeout: 5000 });
    assert.equal(await holdCard.isDisabled(), false);
    await holdTrigger.click();

    await decideBtn.click();
    await page.getByTestId("boring-decisions-view").waitFor();
    await holdTrigger.click();
    await page.getByTestId("shell-v2-hold-menu").waitFor();
    assert.equal(await holdCard.isDisabled(), true, "trip 1 on Decide: feature hold must be disabled");
    assert.match(await page.getByTestId("shell-v2-hold-card-hint").innerText(), /Timeline chart/);
    assert.doesNotMatch((await holdCard.getAttribute("aria-label")) ?? "", /Tile sizing|tile-sizing/);
    await holdTrigger.click();

    await timelineTab.click();
    await gantt.waitFor({ state: "visible" });
    await tileRow.click();
    await holdTrigger.click();
    await page.getByTestId("shell-v2-hold-menu").waitFor();
    assert.equal(await holdCard.isDisabled(), false, "trip 1 back on Timeline: feature hold must be enabled after pick");
    assert.equal(await holdCard.getAttribute("aria-label"), "Hold this feature: Tile sizing");
    await holdCard.click();
    await page.getByTestId("shell-v2-hold-confirm").waitFor();
    await page.getByTestId("shell-v2-hold-yes").click();
    await waitForHold(holds, 1);
    assert.equal(holds.length, 1);
    assert.equal(holds[0].workId, "w-tile");

    // Trip 2: Decide again (feature hold not offered) -> Timeline tab -> pick w-quiet -> Hold sends w-quiet
    await decideBtn.click();
    await page.getByTestId("boring-decisions-view").waitFor();
    await holdTrigger.click();
    await page.getByTestId("shell-v2-hold-menu").waitFor();
    assert.equal(await holdCard.isDisabled(), true, "trip 2 on Decide: feature hold must be disabled");
    assert.doesNotMatch((await holdCard.getAttribute("aria-label")) ?? "", /Tile sizing|Quiet fold rule/);
    await holdTrigger.click();

    await timelineTab.click();
    await gantt.waitFor({ state: "visible" });
    await quietRow.click();
    await holdTrigger.click();
    await page.getByTestId("shell-v2-hold-menu").waitFor();
    assert.equal(await holdCard.isDisabled(), false, "trip 2 back on Timeline: feature hold must be enabled after pick");
    assert.equal(await holdCard.getAttribute("aria-label"), "Hold this feature: Quiet fold rule");
    await holdCard.click();
    await page.getByTestId("shell-v2-hold-confirm").waitFor();
    await page.getByTestId("shell-v2-hold-yes").click();
    await waitForHold(holds, 2);
    assert.equal(holds.length, 2);
    assert.equal(holds[1].workId, "w-quiet");
  });
});

test("calm view (other jobs): H1, unpick, refresh, Escape focus, lift/lane, and Decide roundtrip (two trips)", { skip, timeout: 90_000 }, async t => {
  const decisions = [
    { id: "dec-1", squad: "vibesquad", lane: "desk", ask: "Ship tile sizing?", kind: "yesno", decides: "Unblocks preview", lean: "Yes", alts: ["Yes", "No"], ts: Date.now() - 60_000 },
  ];
  await visit(t, { init: 'localStorage.setItem("vs.timeline.view.v2","waves");localStorage.setItem("vs.timeline.promiseView.v2","timeline");localStorage.setItem("vs.skin","final-mock");' }, async (page, holds, _state, unholds) => {
    await page.route("**/__vibesquad/decisions", r => r.fulfill({ json: { items: decisions } }));

    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    assert.equal(await gantt.getAttribute("data-calm"), "true");

    const unmatchedBtn = gantt.getByTestId("fg-kpi-unmatched");
    const tileRow = gantt.locator('.fg-row[data-feature="single:work:w-tile"]');
    const quietRow = gantt.locator('.fg-row[data-feature="single:work:w-quiet"]');
    const holdTrigger = page.getByTestId("shell-v2-hold-all");
    const holdMenu = page.getByTestId("shell-v2-hold-menu");
    const holdCard = holdMenu.getByTestId("shell-v2-hold-card");
    const decideBtn = page.getByTestId("shell-v2-decide-open");
    const timelineTab = page.locator("#station-tab-timeline");

    // Unnamed jobs sit behind "N other jobs".
    await unmatchedBtn.click();
    await tileRow.waitFor();
    await tileRow.click();

    // Pick -> Hold targets w-tile; Escape on confirm returns focus to choice, second Escape returns focus to Hold trigger.
    await holdTrigger.click();
    await page.waitForFunction(() => /Tile sizing/.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""), null, { timeout: 5000 });
    assert.equal(await holdCard.isDisabled(), false);
    assert.equal(await holdCard.getAttribute("aria-label"), "Hold this feature: Tile sizing");
    await holdCard.click();
    await page.getByTestId("shell-v2-hold-confirm").waitFor();
    await page.keyboard.press("Escape");
    await page.getByTestId("shell-v2-hold-confirm").waitFor({ state: "detached" });
    assert.equal(await holdCard.evaluate(el => el === document.activeElement), true, "Escape on confirm returns focus to choice");
    await page.keyboard.press("Escape");
    await holdMenu.waitFor({ state: "detached" });
    assert.equal(await holdTrigger.evaluate(el => el === document.activeElement), true, "Escape on Hold popover must focus Hold trigger");

    // Background refresh keeps selected unmatched target.
    await page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));
    await new Promise(r => setTimeout(r, 200));
    await holdTrigger.click();
    await holdMenu.waitFor();
    assert.equal(await holdCard.isDisabled(), false);
    assert.equal(await holdCard.getAttribute("aria-label"), "Hold this feature: Tile sizing");
    await page.keyboard.press("Escape");
    await holdMenu.waitFor({ state: "detached" });

    // Deselect clears target and shows hint.
    await tileRow.click();
    await holdTrigger.click();
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="shell-v2-hold-menu"] [data-testid="shell-v2-hold-card"]');
      return btn instanceof HTMLButtonElement && btn.disabled;
    }, null, { timeout: 5000 });
    assert.match(await holdMenu.getByTestId("shell-v2-hold-card-hint").innerText(), /Timeline chart/);
    await holdTrigger.click();

    // Trip 1: Decide disables feature hold -> Timeline tab -> reopen other jobs -> pick w-tile -> Hold sends w-tile.
    await decideBtn.click();
    await page.getByTestId("boring-decisions-view").waitFor();
    await holdTrigger.click();
    await holdMenu.waitFor();
    assert.equal(await holdCard.isDisabled(), true);
    assert.match(await holdMenu.getByTestId("shell-v2-hold-card-hint").innerText(), /Timeline chart/);
    await holdTrigger.click();

    await timelineTab.click();
    await gantt.waitFor({ state: "visible" });
    await unmatchedBtn.click();
    await tileRow.waitFor();
    await tileRow.click();
    await holdTrigger.click();
    await holdMenu.waitFor();
    assert.equal(await holdCard.getAttribute("aria-label"), "Hold this feature: Tile sizing");
    await holdCard.click();
    await page.getByTestId("shell-v2-hold-yes").click();
    await waitForHold(holds, 1);
    assert.equal(holds[0].workId, "w-tile");

    // Trip 2: Decide -> Timeline -> pick w-quiet -> Hold sends w-quiet (w-tile is now held so it moved out of other jobs).
    await decideBtn.click();
    await page.getByTestId("boring-decisions-view").waitFor();
    await holdTrigger.click();
    await holdMenu.waitFor();
    assert.equal(await holdCard.isDisabled(), true);
    await holdTrigger.click();

    await timelineTab.click();
    await gantt.waitFor({ state: "visible" });
    await unmatchedBtn.click();
    await quietRow.waitFor();
    await quietRow.click();
    await holdTrigger.click();
    await holdMenu.waitFor();
    assert.equal(await holdCard.getAttribute("aria-label"), "Hold this feature: Quiet fold rule");
    await holdCard.click();
    await page.getByTestId("shell-v2-hold-yes").click();
    await waitForHold(holds, 2);
    assert.equal(holds[1].workId, "w-quiet");

    // Hold lane (desk: w-quiet + w-tile are both already held, so lift lane).
    await holdTrigger.click();
    const holdLane = holdMenu.getByTestId("shell-v2-hold-lane");
    await page.locator('[data-testid="shell-v2-hold-lane"][data-held="true"]').waitFor();
    assert.match(await holdLane.innerText(), /Resume everything in Desk Redesign/);
    await holdLane.click();
    await page.getByTestId("shell-v2-lift-confirm").waitFor();
    await page.getByTestId("shell-v2-lift-yes").click();
    await waitForHold(unholds, 2);
    assert.deepEqual(unholds.map(h => h.workId).sort(), ["w-quiet", "w-tile"]);
  });
});

test("calm view (named feature & top count): pick piece, unpick, no-card clears, hide finished clears, refresh keeps, Decide roundtrip", { skip, timeout: 90_000 }, async t => {
  const decisions = [
    { id: "dec-1", squad: "vibesquad", lane: "desk", ask: "Ship tile sizing?", kind: "yesno", decides: "Unblocks preview", lean: "Yes", alts: ["Yes", "No"], ts: Date.now() - 60_000 },
  ];
  const agents = AGENTS.map(a => a.id === "rn-run1" || a.id === "rn-run2"
    ? { ...a, labels: { ...a.labels, feature: "Quiet layout", profile: "Implement" } }
    : a).concat(PROMISE_IDLE_AGENT);
  const work = [
    ...WORK,
    { workId: "w-done", project: "vibesquad", lane: "desk", state: "done", nextAction: "Done piece", updatedAt: new Date(Date.now() - 60 * 60_000).toISOString() },
  ];
  const laneFeatureUnits = {
    "vibesquad/desk": [{ id: "w-done", feature: "Quiet layout", goal: "Done piece", status: "done" }],
  };
  await visit(t, { init: 'localStorage.setItem("vs.skin","final-mock");', agents, work, promises: PROMISES, laneNext: {}, laneFeatureUnits }, async (page, holds, _state, unholds) => {
    await page.route("**/__vibesquad/decisions", r => r.fulfill({ json: { items: decisions } }));

    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    assert.equal(await gantt.getAttribute("data-calm"), "true");

    const row = gantt.locator(".fg-row", { hasText: "Quiet layout" });
    await page.waitForFunction(() => [...document.querySelectorAll(".fg-row")].some(r => /Quiet layout/.test(r.textContent ?? "") && r.querySelectorAll(".fg-seg").length === 3));
    if (await row.getAttribute("aria-expanded") !== "true") await row.click();
    await gantt.locator('.fg-row[aria-expanded="true"]', { hasText: "Quiet layout" }).waitFor();

    const holdTrigger = page.getByTestId("shell-v2-hold-all");
    const holdMenu = page.getByTestId("shell-v2-hold-menu");
    const holdCard = holdMenu.getByTestId("shell-v2-hold-card");
    const tilePiece = gantt.getByTestId("fg-piece").filter({ hasText: /tile.sizing/i });

    // Only 2 unfinished pieces shown initially.
    assert.equal(await gantt.getByTestId("fg-piece").count(), 2);

    // Pick unfinished piece -> Hold targets w-tile.
    await tilePiece.click();
    await holdTrigger.click();
    await page.waitForFunction(() => /tile.sizing/i.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""), null, { timeout: 5000 });
    assert.equal(await holdCard.isDisabled(), false);
    await holdTrigger.click();

    // Background refresh keeps selected piece.
    await page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));
    await new Promise(r => setTimeout(r, 200));
    await holdTrigger.click();
    assert.equal(await holdCard.isDisabled(), false);
    assert.match(await holdCard.getAttribute("aria-label") ?? "", /tile.sizing/i);
    await holdTrigger.click();

    // Picking a row with no scheduled card (via "planned" top count) clears target and shows hint.
    await gantt.getByTestId("fg-kpi-planned").click();
    const idleRow = gantt.locator('.fg-row[data-feature="promise:prop-idle"]');
    await idleRow.waitFor();
    await idleRow.click();
    await holdTrigger.click();
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="shell-v2-hold-menu"] [data-testid="shell-v2-hold-card"]');
      return btn instanceof HTMLButtonElement && btn.disabled;
    }, null, { timeout: 5000 });
    assert.match(await holdMenu.getByTestId("shell-v2-hold-card-hint").innerText(), /Timeline chart/);
    await holdTrigger.click();
    await gantt.getByTestId("fg-filter-clear").click();

    // Show finished, pick the finished piece, then click Hide 1 finished -> clears selection and collapses finished.
    if (await row.getAttribute("aria-expanded") !== "true") await row.click();
    await gantt.getByTestId("fg-toggle-finished-pieces").click();
    const donePiece = gantt.getByTestId("fg-piece").filter({ hasText: "Done piece" });
    await donePiece.waitFor();
    await donePiece.click();
    assert.equal(await gantt.getByTestId("fg-selected").locator("h2").innerText(), "Done piece");
    await gantt.getByTestId("fg-toggle-finished-pieces").click();
    assert.equal(await gantt.getByTestId("fg-piece").count(), 2, "Hide 1 finished must collapse finished piece even when it was picked");
    assert.equal(await gantt.getByTestId("fg-selected").locator("h2").innerText(), "Quiet layout");

    // Unpick piece clears target and shows hint.
    await tilePiece.click();
    await tilePiece.click();
    await holdTrigger.click();
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="shell-v2-hold-menu"] [data-testid="shell-v2-hold-card"]');
      return btn instanceof HTMLButtonElement && btn.disabled;
    }, null, { timeout: 5000 });
    assert.match(await holdMenu.getByTestId("shell-v2-hold-card-hint").innerText(), /Timeline chart/);
    await holdTrigger.click();

    // Timeline -> Decide -> Timeline -> pick unfinished piece -> Hold sends w-tile -> lift w-tile.
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decisions-view").waitFor();
    await holdTrigger.click();
    await holdMenu.waitFor();
    assert.equal(await holdCard.isDisabled(), true);
    await holdTrigger.click();

    await page.locator("#station-tab-timeline").click();
    await gantt.waitFor({ state: "visible" });
    if (await row.getAttribute("aria-expanded") !== "true") await row.click();
    await tilePiece.click();
    await holdTrigger.click();
    await holdMenu.waitFor();
    assert.match(await holdCard.getAttribute("aria-label") ?? "", /tile.sizing/i);
    await holdCard.click();
    await page.getByTestId("shell-v2-hold-yes").click();
    await waitForHold(holds, 1);
    assert.equal(holds[0].workId, "w-tile");

    // Lift it back.
    await holdTrigger.click();
    await page.locator('[data-testid="shell-v2-hold-card"][data-held="true"]').waitFor();
    await holdCard.click();
    await page.getByTestId("shell-v2-lift-yes").click();
    await waitForHold(unholds, 1);
    assert.equal(unholds[0].workId, "w-tile");
  });
});
