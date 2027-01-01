import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const iso = (ms) => new Date(ms).toISOString();

const REGISTRY = {
  folders: [{ name: "Sleep", asleep: true }],
  teams: [
    { id: "alpha", name: "Alpha", color: "#8b5cf6", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "main", name: "Main" }] },
    { id: "sleepy", name: "Sleepy", color: "#556677", folder: "Sleep", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "nap", name: "Nap" }] },
  ],
};

const lead = (team) => ({
  id: `lead-${team}`,
  title: `${team} Lead`,
  status: "idle",
  provider: "codex",
  cwd: `/workspace/${team}`,
  labels: { team, lane: "hub", role: "lead" },
});

const ask = (id, ageMin, now) => ({
  id,
  squad: "sleepy",
  lane: "nap",
  ask: `Ask ${id}?`,
  kind: "yesno",
  decides: `What ${id} decides`,
  lean: "Yes",
  alts: ["Yes", "No"],
  ts: now - ageMin * 60_000,
});

const waitingWorker = (id, ageMin, now) => ({
  id,
  title: `sleepy · nap · ${id}`,
  status: "idle",
  provider: "codex",
  cwd: "/workspace/sleepy",
  updatedAt: iso(now - ageMin * 60_000),
  labels: { team: "sleepy", lane: "nap", role: "worker", "needs-you": "pick", "needs-you-reason": "Pick A or B" },
});

const stoppedWorker = (id, ageMin, now) => ({
  id,
  title: `sleepy · nap · ${id}`,
  status: "error",
  lastError: "Worker stopped",
  provider: "codex",
  cwd: "/workspace/sleepy",
  updatedAt: iso(now - ageMin * 60_000),
  labels: { team: "sleepy", lane: "nap", role: "worker" },
});

const heldWork = (workId, ageMin, now) => {
  const heldAt = iso(now - ageMin * 60_000);
  return {
    workId,
    project: "sleepy",
    lane: "nap",
    state: "held",
    waveNumber: 1,
    nextAction: `Held ${workId}`,
    heldAt,
    updatedAt: heldAt,
    checkpoints: [{ ts: heldAt, actor: "scheduler", summary: "Waiting on owner" }],
  };
};

async function assertOldestLabel(t, buildFixture, expectedRe, { expectedSummary } = {}) {
  const now = Date.now();
  const { items = [], agents = [], work = [], timelineByAgent = {}, registry = REGISTRY, setup } = buildFixture(now);
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const deferred = () => {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      return { promise, done: () => { resolve?.(); resolve = null; } };
    };
    const decisionsGate = deferred();
    const schedulerGate = deferred();
    const timelineGates = new Map(Object.keys(timelineByAgent).map((id) => [id, deferred()]));
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        window.__vsRosterSent = false;
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify([lead("alpha"), lead("sleepy"), ...agents])}})}); window.__vsRosterSent = true; },0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", (r) => r.fulfill({ json: registry })],
        ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/scheduler/status*", async (r) => {
          await r.fulfill({ json: { ok: true, projects: { alpha: { currentWave: 1, kickoffCount: 0, held: false }, sleepy: { currentWave: 1, kickoffCount: 0, held: false } }, work } });
          schedulerGate.done();
        }],
        ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", async (r) => {
          await r.fulfill({ json: { items } });
          decisionsGate.done();
        }],
        [/\/runner\/agents\/[^/]+\/timeline\?/, async (r) => {
          const m = /\/runner\/agents\/([^/]+)\/timeline/.exec(r.request().url());
          const id = m ? decodeURIComponent(m[1]) : "";
          await r.fulfill({ json: { entries: timelineByAgent[id] ?? [], hasOlder: false } });
          timelineGates.get(id)?.done();
        }],
        [/\/runner\/agents\/[^/]+\/input$/, (r) => r.fulfill({ json: { ok: true } })],
      ],
    });
    await page.clock.setFixedTime(now);
    await page.goto(`${baseUrl}/?riff=1&calm=1&team=alpha&view=decisions`, { waitUntil: "domcontentloaded" });
    const waitDeadline = Date.now() + 10_000;
    const remaining = () => Math.max(1, waitDeadline - Date.now());
    const withDeadline = (p, label) => {
      let timer;
      return Promise.race([
        p,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), remaining()); }),
      ]).finally(() => clearTimeout(timer));
    };
    await page.waitForFunction(() => window.__vsRosterSent === true, { timeout: remaining() });
    await withDeadline(
      Promise.all([
        decisionsGate.promise,
        schedulerGate.promise,
        ...[...timelineGates.values()].map((g) => g.promise),
      ]),
      "all asleep banner inputs",
    );
    if (setup) await setup(page);
    const scope = page.getByTestId("decide-asleep-scope");
    // Wait for the banner summary counts (independent of which row is oldest) so every input is rendered before asserting oldest.
    if (expectedSummary) {
      await scope.filter({ hasText: expectedSummary }).waitFor({ timeout: remaining() });
    } else {
      await scope.waitFor({ timeout: remaining() });
    }
    assert.match(await scope.innerText(), expectedRe);
  });
}

test("L6 asleep banner names oldest item across ask, waiting, stopped, and held rows", { skip, timeout: 120_000 }, async (t) => {
  const fullSummary = "1 ask, 1 waiting worker, 1 stopped worker and 1 held item in asleep projects not shown";
  await assertOldestLabel(t, (now) => ({
    items: [ask("s-ask", 20, now)],
    agents: [waitingWorker("rn-w", 10, now), stoppedWorker("rn-s", 5, now)],
    work: [heldWork("w-h", 15, now)],
  }), /\(oldest ask \d+m\)/, { expectedSummary: fullSummary });

  await assertOldestLabel(t, (now) => ({
    items: [ask("s-ask", 5, now)],
    agents: [waitingWorker("rn-w", 25, now), stoppedWorker("rn-s", 10, now)],
    work: [heldWork("w-h", 15, now)],
  }), /\(oldest waiting \d+m\)/, { expectedSummary: fullSummary });

  await assertOldestLabel(t, (now) => ({
    items: [ask("s-ask", 5, now)],
    agents: [waitingWorker("rn-w", 10, now), stoppedWorker("rn-s", 30, now)],
    work: [heldWork("w-h", 15, now)],
  }), /\(oldest stopped \d+m\)/, { expectedSummary: fullSummary });

  await assertOldestLabel(t, (now) => ({
    items: [ask("s-ask", 5, now)],
    agents: [waitingWorker("rn-w", 10, now), stoppedWorker("rn-s", 15, now)],
    work: [heldWork("w-h", 35, now)],
  }), /\(oldest held \d+m\)/, { expectedSummary: fullSummary });
});

test("idea-3596: chat-only asleep project shows oldest ask age; shown asleep project is excluded", { skip, timeout: 120_000 }, async (t) => {
  const chatFence = "```vs:decision\nsummary: Sleepy chat ask?\ndecides: Whether sleepy proceeds\ndo: Proceed\nalt: Wait\n```";
  await assertOldestLabel(t, (now) => {
    const chatTs = iso(now - 22 * 60_000);
    return {
      agents: [{ id: "rn-sleep-chat", title: "sleepy · nap · chat", status: "idle", provider: "codex", cwd: "/workspace/sleepy", updatedAt: chatTs, labels: { team: "sleepy", lane: "nap", role: "worker" } }],
      timelineByAgent: { "rn-sleep-chat": [{ timestamp: chatTs, seqStart: 1, item: { type: "assistant_message", text: chatFence } }] },
    };
  }, /\(oldest ask 2[23]m\)/, { expectedSummary: "1 ask in asleep projects not shown" });

  const twoAsleepRegistry = {
    folders: [{ name: "Sleep", asleep: true }],
    teams: [
      ...REGISTRY.teams,
      { id: "dozy", name: "Dozy", color: "#445566", folder: "Sleep", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "nap", name: "Nap" }] },
    ],
  };
  await assertOldestLabel(t, (now) => ({
    registry: twoAsleepRegistry,
    items: [ask("s-old", 50, now), { ...ask("d-new", 12, now), squad: "dozy" }],
    agents: [lead("dozy")],
    setup: async (page) => {
      await page.getByTestId("boring-decision-pill-sleepy").click();
      await page.getByTestId("boring-decision-squad-sleepy").waitFor({ timeout: 5_000 });
    },
  }), /\(oldest ask 1[23]m\)/, { expectedSummary: "1 ask in other asleep projects not shown" });
});
