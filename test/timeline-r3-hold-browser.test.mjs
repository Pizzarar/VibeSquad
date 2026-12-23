import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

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

async function visit(t, { init = "", work = WORK, promises = [], laneNext = {}, agents = AGENTS }, body) {
  const holds = [];
  const unholds = [];
  const state = { status: { projects: { vibesquad: { waveNumber: 1, held: false } }, work: structuredClone(work), laneNext, promises } };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      defaultTimeout: 8000,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.theme","dark");localStorage.setItem("vs.skin","off");${init}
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
  await visit(t, { init: 'localStorage.setItem("vs.timeline.view.v2","waves");localStorage.setItem("vs.skin","final-mock");' }, async (page, holds) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    const tileRow = gantt.locator('.fg-row[data-feature="work:w-tile"]');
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
  await visit(t, { init: 'localStorage.setItem("vs.timeline.view.v2","waves");' }, async (page, holds) => {
    const quietCard = page.locator('[data-timeline-card="work:w-quiet"]').first();
    await quietCard.waitFor();
    await quietCard.click();

    const menu = page.locator(".shell-v2-cockpit-menu > summary");
    const name = page.getByTestId("shell-v2-hold-card-name");
    await menu.click();
    await page.waitForFunction(() => /quiet-fold-rule/.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""));
    await menu.click();

    await page.getByRole("group", { name: "Timeline view" }).getByRole("button", { name: "Features" }).click();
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
  await visit(t, { init: 'localStorage.setItem("vs.timeline.view.v2","waves");' }, async (page, holds) => {
    const quietCard = page.locator('[data-timeline-card="work:w-quiet"]').first();
    await quietCard.waitFor();
    await quietCard.click();

    await page.getByRole("group", { name: "Timeline view" }).getByRole("button", { name: "Board" }).click();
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
  await visit(t, { init: 'localStorage.setItem("vs.skin","final-mock");', promises: PROMISES, agents: [...AGENTS, PROMISE_IDLE_AGENT] }, async (page, holds) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    const tileRow = gantt.locator('.fg-row[data-feature="work:w-tile"]');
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
  await visit(t, { init: 'localStorage.setItem("vs.skin","final-mock");' }, async (page, holds) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    const tileRow = gantt.locator('.fg-row[data-feature="work:w-tile"]');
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
  await visit(t, { init: 'localStorage.setItem("vs.skin","final-mock");' }, async (page, holds) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    await gantt.locator('.fg-row[data-feature="work:w-tile"]').click();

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
  await visit(t, { init: 'localStorage.setItem("vs.skin","final-mock");' }, async (page, holds, _state, unholds) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    const tileRow = gantt.locator('.fg-row[data-feature="work:w-tile"]');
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
  await visit(t, { init: 'localStorage.setItem("vs.timeline.view.v2","waves");' }, async (page, holds) => {
    const quietCard = page.locator('[data-timeline-card="work:w-quiet"]').first();
    await quietCard.waitFor();
    await quietCard.click();

    const menu = page.locator(".shell-v2-cockpit-menu > summary");
    const holdCard = page.getByTestId("shell-v2-hold-card");
    await menu.click();
    await page.waitForFunction(() => /quiet-fold-rule/.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""));
    await menu.click();

    await page.getByRole("group", { name: "Timeline view" }).getByRole("button", { name: "Board" }).click();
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

test("hub112 addition (final-mock): 'no guess yet' label never overlaps incoming dependency line", { skip, timeout: 90_000 }, async t => {
  const now = Date.now();
  const min = 60_000;
  const iso = ms => new Date(ms).toISOString();
  const work = [
    { workId: "w-now", project: "vibesquad", lane: "desk", state: "active", nextAction: "Now bar", dispatch: { attempts: [{ agentId: "rn-run1", ts: iso(now - 30 * min) }] } },
    { workId: "w-hr", project: "vibesquad", lane: "desk", state: "done", nextAction: "Done one", createdAt: iso(now - 120 * min), updatedAt: iso(now - 90 * min) },
    { workId: "w-wk", project: "vibesquad", lane: "desk", state: "queued", nextAction: "Week bar", deadlineAt: iso(now + 4 * 24 * 60 * min) },
  ];
  const laneNext = {
    "vibesquad/desk": [
      { id: "u-after-now", goal: "After now", status: "todo", dependsOn: ["w-now"] },
      { id: "u-after-wk", goal: "After week", status: "todo", dependsOn: ["w-wk"] },
    ],
  };
  await visit(t, { init: 'localStorage.setItem("vs.skin","final-mock");', work, laneNext }, async page => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    await page.waitForSelector('[data-testid="fg-deps-svg"] path');
    // Allow layout effect settle after labelClear state update.
    await new Promise(r => setTimeout(r, 150));

    const issues = await page.evaluate(() => {
      const out = [];
      const chart = document.querySelector(".fg-chart-inner");
      const scroll = document.querySelector(".fg-chart-scroll");
      if (!chart || !scroll) return ["missing chart/scroll"];
      const cRect = chart.getBoundingClientRect();
      const sRect = scroll.getBoundingClientRect();
      const labels = [...document.querySelectorAll(".fg-bar-label")].filter(el => (el.textContent || "").includes("no guess yet"));
      if (labels.length < 2) return [`expected >= 2 'no guess yet' labels, got ${labels.length}`];
      const paths = [...document.querySelectorAll('[data-testid="fg-deps-svg"] path')];
      for (const label of labels) {
        const r = label.getBoundingClientRect();
        if (r.right > sRect.right + 1) out.push(`overflow: ${label.textContent} (${Math.round(r.right)} > ${Math.round(sRect.right)})`);
        for (const p of paths) {
          const nums = (p.getAttribute("d") || "").match(/-?[\d.]+/g)?.map(Number) ?? [];
          for (let i = 0; i + 3 < nums.length; i += 2) {
            const x1 = cRect.left + nums[i], y1 = cRect.top + nums[i + 1];
            const x2 = cRect.left + nums[i + 2], y2 = cRect.top + nums[i + 3];
            const sx1 = Math.min(x1, x2), sx2 = Math.max(x1, x2);
            const sy1 = Math.min(y1, y2), sy2 = Math.max(y1, y2);
            if (sx2 > r.left + 1 && sx1 < r.right - 1 && sy2 > r.top + 1 && sy1 < r.bottom - 1) {
              out.push(`overlap: "${label.textContent}" (${Math.round(r.left)}..${Math.round(r.right)}, ${Math.round(r.top)}..${Math.round(r.bottom)}) vs seg (${Math.round(sx1)}..${Math.round(sx2)}, ${Math.round(sy1)}..${Math.round(sy2)})`);
            }
          }
        }
      }
      return out;
    });
    assert.deepEqual(issues, [], `expected zero 'no guess yet' overlaps: ${JSON.stringify(issues)}`);
  });
});

test("hub134 (final-mock): Timeline -> pick -> Decide (feature hold disabled) -> Timeline tab -> pick -> Hold sends right workId (two trips)", { skip, timeout: 90_000 }, async t => {
  const decisions = [
    { id: "dec-1", squad: "vibesquad", lane: "desk", ask: "Ship tile sizing?", kind: "yesno", decides: "Unblocks preview", lean: "Yes", alts: ["Yes", "No"], ts: Date.now() - 60_000 },
  ];
  await visit(t, { init: 'localStorage.setItem("vs.skin","final-mock");' }, async (page, holds) => {
    await page.route("**/__vibesquad/decisions", r => r.fulfill({ json: { items: decisions } }));

    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    const tileRow = gantt.locator('.fg-row[data-feature="work:w-tile"]');
    const quietRow = gantt.locator('.fg-row[data-feature="work:w-quiet"]');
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
