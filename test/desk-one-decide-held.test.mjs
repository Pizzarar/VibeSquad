import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const NOW = Date.now();
const FIXED_CLOCK_INIT = `(()=>{const R=Date,N=${NOW};class D extends R{constructor(...a){super(...(a.length?a:[N]));}static now(){return N;}}globalThis.Date=D;})();`;
const iso = (ms) => new Date(ms).toISOString();

const REGISTRY = {
  folders: [{ name: "Sleep", asleep: true }],
  teams: [
    {
      id: "alpha",
      name: "Alpha",
      color: "#8b5cf6",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "main", name: "Main", code: "mn" },
      ],
    },
    {
      id: "beta",
      name: "Beta",
      color: "#3b82f6",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "build", name: "Build" },
      ],
    },
    {
      id: "sleepy",
      name: "Sleepy",
      color: "#556677",
      folder: "Sleep",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "nap", name: "Nap" },
      ],
    },
  ],
};

const ask = (id, squad, extra = {}) => ({
  id,
  squad,
  lane: squad === "sleepy" ? "nap" : squad === "beta" ? "build" : "main",
  ask: `Ask ${id}?`,
  kind: "yesno",
  decides: `What ${id} decides`,
  lean: `Yes for ${id}`,
  alts: [`Yes for ${id}`, `No for ${id}`],
  ts: NOW - 60_000,
  ...extra,
});

const lead = (team) => ({
  id: `lead-${team}`,
  title: `${team} Lead`,
  status: "idle",
  provider: "codex",
  cwd: `/workspace/${team}`,
  labels: { team, lane: "hub", role: "lead" },
});

const waitingWorker = (id, team, lane, reason) => ({
  id,
  title: `${team} · ${lane} · ${id}`,
  status: "idle",
  provider: "codex",
  cwd: `/workspace/${team}`,
  updatedAt: iso(NOW - 5 * 60_000),
  labels: { team, lane, role: "worker", "needs-you": "pick", "needs-you-reason": reason },
});

const heldWork = (workId, project, lane, nextAction, reason, ageMin = 10, extra = {}) => {
  const heldAt = iso(NOW - ageMin * 60_000);
  return {
    workId,
    project,
    lane,
    state: "held",
    waveNumber: 1,
    nextAction,
    heldAt,
    updatedAt: heldAt,
    checkpoints: reason ? [{ ts: heldAt, actor: "scheduler", summary: reason }] : [],
    ...extra,
  };
};

const blockedWork = (workId, project, lane, nextAction, promiseRef = "Blocked promise") => ({
  workId,
  project,
  lane,
  state: "blocked",
  waveNumber: 1,
  nextAction,
  promiseRef,
  updatedAt: iso(NOW - 4 * 60_000),
});

async function openMockPage(t, {
  items = [],
  agents = [],
  work = [],
  getWork,
  onUnhold,
  path = "/?riff=1&calm=1&team=alpha&view=decisions",
  width = 1440,
  height = 900,
  initExtra = "",
  readOnly = false,
  skin = true,
}, body) {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + path,
      contextOptions: { viewport: { width, height } },
      initScript: `${FIXED_CLOCK_INIT}localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");${skin ? 'localStorage.setItem("vs.skin","final-mock");' : 'localStorage.setItem("vs.skin", "off");'}localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");${initExtra}
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})}); },0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", (r) => r.fulfill({ json: REGISTRY })],
        ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner", ...(readOnly ? { readOnly: true } : {}) } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/bugs/hits*", (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({
          json: {
            ok: true,
            projects: {
              alpha: { currentWave: 1, kickoffCount: 0, held: false },
              beta: { currentWave: 1, kickoffCount: 0, held: false },
              sleepy: { currentWave: 1, kickoffCount: 0, held: false },
            },
            work: getWork ? getWork() : work,
          },
        })],
        ["**/__vibesquad/scheduler/unhold", async (r) => {
          const payload = JSON.parse(r.request().postData() || "{}");
          if (onUnhold) return onUnhold(r, payload);
          await r.fulfill({ json: { ok: true, work: { workId: payload.workId, state: "queued" } } });
        }],
        ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: [], hasOlder: false } })],
        [/\/runner\/agents\/[^/]+\/input$/, (r) => r.fulfill({ json: { ok: true } })],
      ],
    });
    await body(page);
  });
}

test("M1 desktop: On hold section shows row fields, keeps counts/badges unchanged, preserves section order, and skips exact matching resume ask only", { skip, timeout: 120_000 }, async (t) => {
  const items = [
    ask("a1", "alpha", {
      kind: "action",
      action: { verb: "unhold", args: { workId: "w-held-dup" } },
      asker: { id: "rn-dup", title: "Dup worker", live: true },
    }),
    ask("a-unrelated", "alpha", { asker: { id: "rn-dup", title: "Dup worker", live: true } }),
  ];
  const agents = [
    lead("alpha"),
    lead("beta"),
    waitingWorker("rn-wait", "alpha", "main", "Pick A or B"),
    { id: "rn-dup", title: "Dup worker", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "main", role: "worker" } },
  ];
  const work = [
    heldWork("w-held-1", "alpha", "main", "Paused export job", "Waiting for owner review", 12, {
      dispatch: { attempts: [{ agentId: "rn-dup", ts: iso(NOW - 12 * 60_000) }] },
    }),
    heldWork("w-held-dup", "alpha", "main", "Dup held job", "Has matching open resume action", 9, {
      dispatch: { attempts: [{ agentId: "rn-dup", ts: iso(NOW - 9 * 60_000) }] },
    }),
    blockedWork("w-blocked-1", "alpha", "main", "Blocked deploy"),
  ];
  await openMockPage(t, { items, agents, work, skin: false }, async (page) => {
    const heldSec = page.getByTestId("decide-held-work");
    await heldSec.waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("decide-held-work-count").innerText(), "1", "exact matching resume ask excluded; unrelated ask keeps held row visible");
    assert.equal(await page.getByTestId("decide-held-held:w-held-dup").count(), 0);
    const row = page.getByTestId("decide-held-held:w-held-1");
    const rowText = await row.innerText();
    assert.match(rowText, /Paused export job/);
    assert.match(rowText, /Alpha/);
    assert.match(rowText, /Main/);
    assert.match(rowText, /Waiting for owner review/);
    assert.match(rowText, /12m/);
    assert.match(await page.getByTestId("decide-held-work-note").innerText(), /Not counted above/);

    // One Decide count and all badges stay strictly equal to asks + proposals (2).
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "2 asks need you");
    assert.match(await page.getByTestId("shell-v2-decide-open").innerText(), /(?<!\d)2(?!\d)/);
    assert.match(await page.getByTestId("shell-v2-rail-decide").innerText(), /(?<!\d)2(?!\d)/);
    assert.equal(await page.getByTestId("boring-decision-pill-alpha").locator(".boring-decision-pill-count").innerText(), "2");
    assert.equal(await page.title(), "(2) VibeSquad");

    // Section order: decision feed -> waiting in chat -> On hold -> Blocked work -> More/Done.
    const order = await page.evaluate(() => {
      const ids = ["boring-decision-feed", "decide-waiting-in-chat", "decide-held-work", "decide-blocked-work", "decide-more-fold"];
      return ids.map((id) => {
        const el = document.querySelector(`[data-testid="${id}"]`);
        return el ? el.getBoundingClientRect().top : -1;
      });
    });
    assert.ok(order.every((y) => y >= 0), `all sections present: ${JSON.stringify(order)}`);
    for (let i = 1; i < order.length; i++) {
      assert.ok(order[i] >= order[i - 1], `section ${i} must appear after section ${i - 1}: ${JSON.stringify(order)}`);
    }
  });

  // Final-mock skin ON: strict equivalents (single title bar, left-list section order, badges unchanged).
  // Note: the new <select> project filter does not render a per-project count badge.
  await openMockPage(t, { items, agents, work, skin: true }, async (page) => {
    const heldSec = page.getByTestId("decide-held-work");
    await heldSec.waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("decide-held-work-count").innerText(), "1", "skin-on: exact matching resume ask excluded; unrelated ask keeps held row visible");
    assert.equal(await page.getByTestId("decide-held-held:w-held-dup").count(), 0);
    const row = page.getByTestId("decide-held-held:w-held-1");
    const rowText = await row.innerText();
    assert.match(rowText, /Paused export job/);
    assert.match(rowText, /Alpha/);
    assert.match(rowText, /Main/);
    assert.match(rowText, /Waiting for owner review/);
    assert.match(rowText, /12m/);
    assert.match(await page.getByTestId("decide-held-work-note").innerText(), /Not counted above/);

    assert.equal(await page.getByTestId("shell-v2-station-ramp").count(), 1, "skin-on: single shared title bar");
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "Decide: 2 waiting");
    assert.match(await page.getByTestId("shell-v2-decide-open").innerText(), /(?<!\d)2(?!\d)/);
    assert.equal(await page.getByTestId("shell-v2-rail-decide").count(), 0, "skin-on: separate rail Decide link is hidden in mock rail");
    assert.equal(await page.locator('[data-rail-project="alpha"] .shell-v2-rail-badge').innerText(), "2", "skin-on: rail alpha tile badge matches asks + proposals");
    const alphaOption = page.getByTestId("decide-mock-project-filter").locator('option[value="alpha"]');
    assert.equal(await alphaOption.count(), 1, "skin-on: alpha option present in project filter");
    assert.equal(await page.title(), "(2) VibeSquad");

    const queueOrder = await page.evaluate(() => {
      const queue = document.querySelector('[data-testid="decide-mock-queue"]');
      const ids = ["decide-mock-questions", "decide-waiting-in-chat", "decide-held-work", "decide-blocked-work"];
      return {
        items: ids.map((id) => {
          const el = queue?.querySelector(`[data-testid="${id}"]`);
          return { id, inQueue: Boolean(el), top: el ? el.getBoundingClientRect().top : -1 };
        }),
        moreInFocus: Boolean(document.querySelector('[data-testid="decide-mock-focus"] [data-testid="decide-more-fold"]')),
      };
    });
    assert.ok(queueOrder.items.every((x) => x.inQueue && x.top >= 0), `skin-on: all left-list sections present: ${JSON.stringify(queueOrder)}`);
    for (let i = 1; i < queueOrder.items.length; i++) {
      assert.ok(queueOrder.items[i].top >= queueOrder.items[i - 1].top, `skin-on: ${queueOrder.items[i].id} must appear after ${queueOrder.items[i - 1].id}: ${JSON.stringify(queueOrder)}`);
    }
    assert.ok(queueOrder.moreInFocus, "skin-on: More fold (Standing waivers / Live status) present in focus column");
  });
});

test("M1 desktop: On hold caps at 5 rows with Show more, handles asleep projects, and keeps badges unchanged", { skip, timeout: 120_000 }, async (t) => {
  const agents = [lead("alpha"), lead("sleepy")];
  const work = [
    ...Array.from({ length: 7 }, (_, i) => heldWork(`w-h${i + 1}`, "alpha", "main", `Held alpha ${i + 1}`, `Reason ${i + 1}`, i + 2)),
    heldWork("w-sleep-h1", "sleepy", "nap", "Sleepy held task", "Asleep hold", 15),
  ];
  await openMockPage(t, { items: [], agents, work, skin: false }, async (page) => {
    const heldSec = page.getByTestId("decide-held-work");
    await heldSec.waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("decide-held-work-count").innerText(), "7");
    assert.equal(await heldSec.locator('[data-row-type="held"]').count(), 5);
    await page.getByTestId("decide-held-work-more").click();
    assert.equal(await heldSec.locator('[data-row-type="held"]').count(), 7);
    assert.equal(await page.getByTestId("decide-held-work-more").innerText(), "Show fewer");

    // Asleep held row is hidden by default and mentioned in banner.
    assert.equal(await page.getByTestId("decide-held-held:w-sleep-h1").count(), 0);
    const scope = page.getByTestId("decide-asleep-scope");
    await scope.waitFor({ timeout: 10_000 });
    assert.match(await scope.innerText(), /1 held item in asleep projects not shown/);
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "0 asks need you");
    assert.equal(await page.getByTestId("shell-v2-decide-open").innerText(), "Decide");
    assert.doesNotMatch(await page.getByTestId("shell-v2-rail-decide").innerText(), /\d/);

    await page.getByTestId("decide-show-asleep").click();
    await page.getByTestId("decide-held-held:w-sleep-h1").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("decide-held-work-count").innerText(), "8");
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "0 asks need you");
  });

  // Final-mock skin ON: strict equivalents.
  await openMockPage(t, { items: [], agents, work, skin: true }, async (page) => {
    const heldSec = page.getByTestId("decide-held-work");
    await heldSec.waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("decide-held-work-count").innerText(), "7");
    assert.equal(await heldSec.locator('[data-row-type="held"]').count(), 5);
    await page.getByTestId("decide-held-work-more").click();
    assert.equal(await heldSec.locator('[data-row-type="held"]').count(), 7);
    assert.equal(await page.getByTestId("decide-held-work-more").innerText(), "Show fewer");

    assert.equal(await page.getByTestId("decide-held-held:w-sleep-h1").count(), 0);
    const scope = page.getByTestId("decide-asleep-scope");
    await scope.waitFor({ timeout: 10_000 });
    assert.match(await scope.innerText(), /1 held item in asleep projects not shown/);
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "Decide: 0 waiting");
    assert.equal(await page.getByTestId("shell-v2-decide-open").innerText(), "Decide");
    assert.equal(await page.getByTestId("shell-v2-rail-decide").count(), 0, "skin-on: separate rail Decide link is hidden in mock rail");
    assert.equal(await page.locator('[data-rail-project] .shell-v2-rail-badge').count(), 0, "skin-on: no numeric rail badges when 0 asks need you");

    await page.getByTestId("decide-show-asleep").click();
    await page.getByTestId("decide-held-held:w-sleep-h1").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("decide-held-work-count").innerText(), "8");
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "Decide: 0 waiting");
  });
});

test("M1 desktop: Resume reuses HoldControls confirm dialog (cancel, success, 403 refused, 500 error)", { skip, timeout: 120_000 }, async (t) => {
  const agents = [lead("alpha")];
  let currentWork = [heldWork("w-res-1", "alpha", "main", "Resumable task", "Owner hold", 6)];
  let mode = "refuse";
  const calls = [];
  await openMockPage(t, {
    items: [],
    agents,
    initExtra: `localStorage.setItem("vs.timeline.promiseView.v2","timeline");`,
    getWork: () => currentWork,
    onUnhold: async (r, payload) => {
      calls.push({ mode, payload });
      if (mode === "refuse") return r.fulfill({ status: 403, json: { error: "scheduler requires owner" } });
      if (mode === "error") return r.fulfill({ status: 500, json: { error: "disk unavailable" } });
      currentWork = [];
      return r.fulfill({ json: { ok: true, work: { workId: payload.workId, state: "queued" } } });
    },
  }, async (page) => {
    const row = page.getByTestId("decide-held-held:w-res-1");
    await row.waitFor({ timeout: 10_000 });

    // Cancel confirmation sends no request.
    await row.getByRole("button", { name: /Lift hold: Card/ }).click();
    const confirm = row.getByTestId("shell-v2-lift-confirm");
    await confirm.waitFor({ timeout: 5_000 });
    await confirm.getByTestId("shell-v2-lift-no").click();
    assert.equal(calls.length, 0);

    // 403 refusal shows error alert and keeps the row.
    await row.getByRole("button", { name: /Lift hold: Card/ }).click();
    await row.getByTestId("shell-v2-lift-yes").click();
    await row.locator('[role="alert"]').filter({ hasText: /Lift failed: scheduler requires owner/ }).waitFor({ timeout: 5_000 });
    assert.equal(calls.length, 1);

    // 500 server error shows error alert and keeps the row.
    mode = "error";
    await row.getByRole("button", { name: /Lift hold: Card/ }).click();
    await row.getByTestId("shell-v2-lift-yes").click();
    await row.locator('[role="alert"]').filter({ hasText: /Lift failed: disk unavailable/ }).waitFor({ timeout: 5_000 });
    assert.equal(calls.length, 2);

    // Success removes the row after scheduler refresh.
    mode = "ok";
    await row.getByRole("button", { name: /Lift hold: Card/ }).click();
    await row.getByTestId("shell-v2-lift-yes").click();
    await page.getByTestId("decide-held-work").waitFor({ state: "detached", timeout: 10_000 });
    assert.equal(calls.length, 3);
    assert.equal(calls[2].payload.workId, "w-res-1");
  });
});

test("M1 desktop: Go to Decide on a held row that disappears before Decide refreshes shows the gone notice", { skip, timeout: 120_000 }, async (t) => {
  const agents = [lead("alpha"), lead("beta")];
  let currentWork = [heldWork("w-vanish", "alpha", "main", "Vanishing hold", "Gone soon", 7)];
  await openMockPage(t, {
    items: [ask("b1", "beta")],
    agents,
    initExtra: `localStorage.setItem("vs.timeline.promiseView.v2","timeline");`,
    getWork: () => currentWork,
    path: "/?riff=1&calm=1&team=alpha",
  }, async (page) => {
    const timelineBtn = page.locator(".shell-v2-station-strip").getByRole("button", { name: /Timeline/ });
    await timelineBtn.waitFor({ timeout: 10_000 });
    await timelineBtn.click();
    await page.getByTestId("shell-v2-timeline").waitFor({ timeout: 10_000 });
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor({ timeout: 10_000 });
    const row = gantt.locator(`.fg-row[data-rows*='"work:w-vanish"']`);
    await row.waitFor({ timeout: 10_000 });
    await row.click();
    // Drop the held row server-side before Go to Decide opens Decide.
    currentWork = [];
    await gantt.getByTestId("fg-selected").getByRole("button", { name: "Go to Decide" }).click();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await page.getByTestId("decide-ask-gone-notice").waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('[data-ask-id="b1"][data-targeted="true"]').count(), 0);
  });
});

test("M1 phone: On hold section shows row outside Needs you count and Resume works", { skip, timeout: 120_000 }, async (t) => {
  const agents = [lead("alpha")];
  let currentWork = [heldWork("w-ph-1", "alpha", "main", "Phone held task", "Tap resume", 4)];
  const unholdCalls = [];
  await openMockPage(t, {
    items: [ask("a1", "alpha")],
    agents,
    initExtra: `localStorage.setItem("vs.timeline.promiseView.v2","timeline");`,
    getWork: () => currentWork,
    onUnhold: async (r, payload) => {
      unholdCalls.push(payload);
      currentWork = [];
      return r.fulfill({ json: { ok: true, work: { workId: payload.workId, state: "queued" } } });
    },
    path: "/?riff=1&calm=1&team=alpha",
    width: 390,
    height: 844,
  }, async (page) => {
    await page.locator("#shell-v2-phone-tab-needs").click();
    const row = page.getByTestId("decide-held-held:w-ph-1");
    await row.waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("decide-held-work-count").innerText(), "1");
    assert.match(await page.locator("#shell-v2-phone-tab-needs").innerText(), /(?<!\d)1(?!\d)/, "phone tab counts asks only");
    await row.getByRole("button", { name: /Lift hold: Card/ }).click();
    await row.getByTestId("shell-v2-lift-yes").click();
    await page.getByTestId("decide-held-work").waitFor({ state: "detached", timeout: 10_000 });
    assert.equal(unholdCalls.length, 1);
    assert.equal(unholdCalls[0].workId, "w-ph-1");
  });
});

async function assertHeldOverlayFits(page, row, selector, { belowMain }) {
  const layout = await row.evaluate((el, { sel, expectBelow }) => {
    const rowRect = el.getBoundingClientRect();
    const main = el.querySelector(".boring-decision-offscreen-main");
    const mainRect = main.getBoundingClientRect();
    const ask = el.querySelector(".boring-decision-ask");
    const askRect = ask.getBoundingClientRect();
    const box = el.querySelector(sel);
    const boxRect = box.getBoundingClientRect();
    const buttons = [...box.querySelectorAll("button")].map((b) => {
      const r = b.getBoundingClientRect();
      return { text: b.textContent?.trim(), left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });
    const span = box.querySelector("span");
    const spanRect = span ? span.getBoundingClientRect() : null;
    const hitAsk = document.elementFromPoint(
      Math.min(Math.max(askRect.left + 8, 1), innerWidth - 1),
      Math.min(Math.max(askRect.top + 8, 1), innerHeight - 1),
    );
    const overlaps = !(boxRect.right <= mainRect.left + 1 || boxRect.left >= mainRect.right - 1 || boxRect.bottom <= mainRect.top + 1 || boxRect.top >= mainRect.bottom - 1);
    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth,
      innerHeight,
      row: { left: rowRect.left, right: rowRect.right, top: rowRect.top, bottom: rowRect.bottom },
      main: { width: mainRect.width, bottom: mainRect.bottom },
      box: { left: boxRect.left, right: boxRect.right, top: boxRect.top, bottom: boxRect.bottom },
      span: spanRect ? { left: spanRect.left, right: spanRect.right, top: spanRect.top, bottom: spanRect.bottom } : null,
      buttons,
      overlaps,
      askCoveredByBox: Boolean(hitAsk && box.contains(hitAsk)),
      belowOk: !expectBelow || boxRect.top >= mainRect.bottom - 1,
    };
  }, { sel: selector, expectBelow: belowMain });

  assert.ok(layout.scrollWidth <= layout.innerWidth + 1, `no horizontal scroll: ${JSON.stringify(layout)}`);
  assert.ok(layout.main.width >= 100, `card text keeps readable width: ${JSON.stringify(layout)}`);
  assert.equal(layout.overlaps, false, `overlay does not overlap card text: ${JSON.stringify(layout)}`);
  assert.equal(layout.askCoveredByBox, false, `card title not covered by overlay: ${JSON.stringify(layout)}`);
  assert.ok(layout.belowOk, `on phone, overlay drops below card text: ${JSON.stringify(layout)}`);
  const inside = (r, label) => {
    assert.ok(r.left >= layout.row.left - 1 && r.right <= layout.row.right + 1, `${label} horizontally inside row: ${JSON.stringify(layout)}`);
    assert.ok(r.top >= layout.row.top - 1 && r.bottom <= layout.row.bottom + 1, `${label} vertically inside row: ${JSON.stringify(layout)}`);
    assert.ok(r.left >= -1 && r.right <= layout.innerWidth + 1, `${label} horizontally inside viewport: ${JSON.stringify(layout)}`);
    assert.ok(r.top >= -1 && r.bottom <= layout.innerHeight + 1, `${label} vertically inside viewport: ${JSON.stringify(layout)}`);
  };
  inside(layout.box, selector);
  if (layout.span) inside(layout.span, `${selector} > span`);
  for (const btn of layout.buttons) inside(btn, `button ${btn.text}`);
}

for (const [label, width, height, path] of [
  ["phone 390x844", 390, 844, "/?riff=1&calm=1&team=alpha"],
  ["desktop 1440x900", 1440, 900, "/?riff=1&calm=1&team=alpha&view=decisions"],
]) {
  test(`F1 ${label}: Resume confirmation and error wrap inside row without covering card text (short and long title)`, { skip, timeout: 120_000 }, async (t) => {
    const agents = [lead("alpha")];
    const longTitle = `LongTitle-${"X".repeat(160)}-END`;
    const work = [
      heldWork("w-f1-short", "alpha", "main", "Paused export job", "Waiting for owner review", 12),
      heldWork("w-f1-long", "alpha", "main", longTitle, "Waiting for owner review", 8),
    ];
    await openMockPage(t, {
      items: [],
      agents,
      work,
      onUnhold: async (r) => r.fulfill({ status: 403, json: { error: "scheduler requires owner with a longer explanation for wrapping" } }),
      path,
      width,
      height,
    }, async (page) => {
      if (width <= 720) await page.locator("#shell-v2-phone-tab-needs").click();

      const shortRow = page.getByTestId("decide-held-held:w-f1-short");
      await shortRow.waitFor({ timeout: 10_000 });
      await shortRow.getByRole("button", { name: /Lift hold: Card/ }).click();
      await shortRow.getByTestId("shell-v2-lift-confirm").waitFor({ timeout: 5_000 });
      await shortRow.scrollIntoViewIfNeeded();
      await assertHeldOverlayFits(page, shortRow, ".shell-v2-lift", { belowMain: width <= 720 });

      await shortRow.getByTestId("shell-v2-lift-yes").click();
      await shortRow.locator(".shell-v2-hold-error").waitFor({ timeout: 5_000 });
      await shortRow.scrollIntoViewIfNeeded();
      await assertHeldOverlayFits(page, shortRow, ".shell-v2-hold-error", { belowMain: width <= 720 });

      const longRow = page.getByTestId("decide-held-held:w-f1-long");
      await longRow.scrollIntoViewIfNeeded();
      await longRow.getByRole("button", { name: /Lift hold: Card/ }).click();
      await longRow.getByTestId("shell-v2-lift-confirm").waitFor({ timeout: 5_000 });
      await longRow.scrollIntoViewIfNeeded();
      await assertHeldOverlayFits(page, longRow, ".shell-v2-lift", { belowMain: width <= 720 });
    });
  });
}

test("F2 desktop: successful Resume moves focus to next row, prev row, On hold heading, then Decide heading", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    lead("alpha"),
    { id: "rn-dup", title: "Dup worker", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "main", role: "worker" } },
  ];
  let currentWork = [
    heldWork("w-f2-1", "alpha", "main", "Held one", "Reason 1", 12, {
      dispatch: { attempts: [{ agentId: "rn-dup", ts: iso(NOW - 12 * 60_000) }] },
    }),
    heldWork("w-f2-2", "alpha", "main", "Held two", "Reason 2", 10),
    heldWork("w-f2-3", "alpha", "main", "Held three", "Reason 3", 8),
  ];
  let currentItems = [];
  let statusError = false;
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?riff=1&calm=1&team=alpha&view=decisions",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `${FIXED_CLOCK_INIT}localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.skin","final-mock");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})}); },0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", (r) => r.fulfill({ json: REGISTRY })],
        ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/bugs/hits*", (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        ["**/__vibesquad/scheduler/status*", (r) => statusError
          ? r.fulfill({ status: 500, json: { error: "down" } })
          : r.fulfill({ json: { ok: true, projects: { alpha: { currentWave: 1, kickoffCount: 0, held: false } }, work: currentWork } })],
        ["**/__vibesquad/scheduler/unhold", async (r) => {
          const payload = JSON.parse(r.request().postData() || "{}");
          if (payload.workId !== "w-f2-1") {
            currentWork = currentWork.filter((w) => w.workId !== payload.workId);
          }
          await r.fulfill({ json: { ok: true, work: { workId: payload.workId, state: "queued" } } });
        }],
        ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: currentItems } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
    });
    const activeInfo = () => page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      text: document.activeElement?.textContent?.trim(),
      row: document.activeElement?.closest('[data-row-type="held"]')?.getAttribute("data-testid") ?? null,
    }));

    // 1. Middle row leaves -> focus moves to next row's Resume button (w-f2-3).
    const r2 = page.getByTestId("decide-held-held:w-f2-2");
    await r2.waitFor({ timeout: 10_000 });
    await r2.getByRole("button", { name: /Lift hold: Card/ }).click();
    await r2.getByTestId("shell-v2-lift-yes").click();
    await r2.waitFor({ state: "detached", timeout: 10_000 });
    assert.deepEqual(await activeInfo(), { tag: "BUTTON", text: "▶ Resume", row: "decide-held-held:w-f2-3" });

    // 2. Last row leaves -> focus moves to previous row's Resume button (w-f2-1).
    const r3 = page.getByTestId("decide-held-held:w-f2-3");
    await r3.getByRole("button", { name: /Lift hold: Card/ }).click();
    await r3.getByTestId("shell-v2-lift-yes").click();
    await r3.waitFor({ state: "detached", timeout: 10_000 });
    assert.deepEqual(await activeInfo(), { tag: "BUTTON", text: "▶ Resume", row: "decide-held-held:w-f2-1" });

    // 3. Final row leaves while On hold stays mounted (heldWorkUnknown + deduped away) -> focus moves to On hold heading.
    statusError = true;
    const r1 = page.getByTestId("decide-held-held:w-f2-1");
    await r1.getByRole("button", { name: /Lift hold: Card/ }).click();
    await r1.getByTestId("shell-v2-lift-yes").click();
    await page.getByTestId("decide-held-work-count").getByText("last known 1").waitFor({ timeout: 10_000 });
    currentItems = [ask("a-dup", "alpha", {
      kind: "action",
      action: { verb: "unhold", args: { workId: "w-f2-1" } },
      asker: { id: "rn-dup", title: "Dup worker", live: true },
    })];
    await page.evaluate(() => document.querySelector('[data-testid="boring-decision-refresh"]')?.click());
    await page.getByTestId("decide-held-work-unknown").waitFor({ timeout: 10_000 });
    assert.deepEqual(await activeInfo(), { tag: "H2", text: "On hold", row: null });
  });

  // 4. Final row leaves and On hold section unmounts -> focus moves to Decide heading (both skins).
  for (const [skin, expectedText] of [[false, "Decide"], [true, "Decide: 0 waiting"]]) {
    let singleWork = [heldWork("w-f2-only", "alpha", "main", "Only held", "Last item", 5)];
    await openMockPage(t, {
      items: [],
      agents,
      skin,
      getWork: () => singleWork,
      onUnhold: async (r, payload) => {
        singleWork = [];
        await r.fulfill({ json: { ok: true, work: { workId: payload.workId, state: "queued" } } });
      },
    }, async (page) => {
      const only = page.getByTestId("decide-held-held:w-f2-only");
      await only.waitFor({ timeout: 10_000 });
      await only.getByRole("button", { name: /Lift hold: Card/ }).click();
      await only.getByTestId("shell-v2-lift-yes").click();
      await page.getByTestId("decide-held-work").waitFor({ state: "detached", timeout: 10_000 });
      const active = await page.evaluate(() => ({ tag: document.activeElement?.tagName, text: document.activeElement?.textContent?.trim() }));
      assert.deepEqual(active, { tag: "H1", text: expectedText });
    });
  }
});

test("F2 desktop: successful Resume does not steal focus from a text box focused while in flight", { skip, timeout: 120_000 }, async (t) => {
  const agents = [lead("alpha")];
  let currentWork = [
    heldWork("w-f2-tb1", "alpha", "main", "Slow resume", "Wait", 5),
    heldWork("w-f2-tb2", "alpha", "main", "Other held", "Stays", 4),
  ];
  await openMockPage(t, {
    items: [ask("a1", "alpha")],
    agents,
    initExtra: `localStorage.setItem("vs.timeline.promiseView.v2","timeline");`,
    getWork: () => currentWork,
    onUnhold: async (r, payload) => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      currentWork = currentWork.filter((w) => w.workId !== payload.workId);
      await r.fulfill({ json: { ok: true, work: { workId: payload.workId, state: "queued" } } });
    },
  }, async (page) => {
    const row = page.getByTestId("decide-held-held:w-f2-tb1");
    await row.waitFor({ timeout: 10_000 });
    await row.getByRole("button", { name: /Lift hold: Card/ }).click();
    await row.getByTestId("shell-v2-lift-yes").click();
    const reply = page.getByTestId("boring-decision-input-a1");
    await reply.click();
    await reply.fill("keep my focus");
    await row.waitFor({ state: "detached", timeout: 10_000 });
    const active = await page.evaluate(() => ({
      testid: document.activeElement?.getAttribute("data-testid"),
      value: document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement ? document.activeElement.value : null,
    }));
    assert.deepEqual(active, { testid: "boring-decision-input-a1", value: "keep my focus" });
  });
});
