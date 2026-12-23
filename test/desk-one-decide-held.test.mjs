import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const NOW = Date.now();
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
}, body) {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + path,
      contextOptions: { viewport: { width, height } },
      initScript: `localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.skin","final-mock");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");${initExtra}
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

test("M1 desktop: On hold section shows row fields, keeps counts/badges unchanged, preserves section order, and skips duplicate open ask", { skip, timeout: 120_000 }, async (t) => {
  const items = [
    ask("a1", "alpha", { asker: { id: "rn-dup", title: "Dup worker", live: true } }),
  ];
  const agents = [
    lead("alpha"),
    lead("beta"),
    waitingWorker("rn-wait", "alpha", "main", "Pick A or B"),
    { id: "rn-dup", title: "Dup worker", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "main", role: "worker" } },
  ];
  const work = [
    heldWork("w-held-1", "alpha", "main", "Paused export job", "Waiting for owner review", 12),
    heldWork("w-held-dup", "alpha", "main", "Dup held job", "Has matching open ask", 9, {
      dispatch: { attempts: [{ agentId: "rn-dup", ts: iso(NOW - 9 * 60_000) }] },
    }),
    blockedWork("w-blocked-1", "alpha", "main", "Blocked deploy"),
  ];
  await openMockPage(t, { items, agents, work }, async (page) => {
    const heldSec = page.getByTestId("decide-held-work");
    await heldSec.waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("decide-held-work-count").innerText(), "1", "duplicate held row excluded");
    assert.equal(await page.getByTestId("decide-held-held:w-held-dup").count(), 0);
    const row = page.getByTestId("decide-held-held:w-held-1");
    const rowText = await row.innerText();
    assert.match(rowText, /Paused export job/);
    assert.match(rowText, /Alpha/);
    assert.match(rowText, /Main/);
    assert.match(rowText, /Waiting for owner review/);
    assert.match(rowText, /12m/);
    assert.match(await page.getByTestId("decide-held-work-note").innerText(), /Not counted above/);

    // One Decide count and all badges stay strictly equal to asks + proposals (1).
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "1 ask needs you");
    assert.match(await page.getByTestId("shell-v2-decide-open").innerText(), /(?<!\d)1(?!\d)/);
    assert.match(await page.getByTestId("shell-v2-rail-decide").innerText(), /(?<!\d)1(?!\d)/);
    assert.equal(await page.getByTestId("boring-decision-pill-alpha").locator(".boring-decision-pill-count").innerText(), "1");
    assert.equal(await page.title(), "(1) VibeSquad");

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
});

test("M1 desktop: On hold caps at 5 rows with Show more, handles asleep projects, and keeps badges unchanged", { skip, timeout: 120_000 }, async (t) => {
  const agents = [lead("alpha"), lead("sleepy")];
  const work = [
    ...Array.from({ length: 7 }, (_, i) => heldWork(`w-h${i + 1}`, "alpha", "main", `Held alpha ${i + 1}`, `Reason ${i + 1}`, i + 2)),
    heldWork("w-sleep-h1", "sleepy", "nap", "Sleepy held task", "Asleep hold", 15),
  ];
  await openMockPage(t, { items: [], agents, work }, async (page) => {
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
});

test("M1 desktop: Resume reuses HoldControls confirm dialog (cancel, success, 403 refused, 500 error)", { skip, timeout: 120_000 }, async (t) => {
  const agents = [lead("alpha")];
  let currentWork = [heldWork("w-res-1", "alpha", "main", "Resumable task", "Owner hold", 6)];
  let mode = "refuse";
  const calls = [];
  await openMockPage(t, {
    items: [],
    agents,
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
    getWork: () => currentWork,
    path: "/?riff=1&calm=1&team=alpha",
  }, async (page) => {
    const timelineBtn = page.locator(".shell-v2-station-strip").getByRole("button", { name: /Timeline/ });
    await timelineBtn.waitFor({ timeout: 10_000 });
    await timelineBtn.click();
    await page.getByTestId("shell-v2-timeline").waitFor({ timeout: 10_000 });
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor({ timeout: 10_000 });
    const row = gantt.locator('[data-feature="work:w-vanish"]');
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
