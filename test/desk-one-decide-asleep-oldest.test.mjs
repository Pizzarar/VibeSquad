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

const ask = (id, ageMin) => ({
  id,
  squad: "sleepy",
  lane: "nap",
  ask: `Ask ${id}?`,
  kind: "yesno",
  decides: `What ${id} decides`,
  lean: "Yes",
  alts: ["Yes", "No"],
  ts: NOW - ageMin * 60_000,
});

const waitingWorker = (id, ageMin) => ({
  id,
  title: `sleepy · nap · ${id}`,
  status: "idle",
  provider: "codex",
  cwd: "/workspace/sleepy",
  updatedAt: iso(NOW - ageMin * 60_000),
  labels: { team: "sleepy", lane: "nap", role: "worker", "needs-you": "pick", "needs-you-reason": "Pick A or B" },
});

const stoppedWorker = (id, ageMin) => ({
  id,
  title: `sleepy · nap · ${id}`,
  status: "error",
  lastError: "Worker stopped",
  provider: "codex",
  cwd: "/workspace/sleepy",
  updatedAt: iso(NOW - ageMin * 60_000),
  labels: { team: "sleepy", lane: "nap", role: "worker" },
});

const heldWork = (workId, ageMin) => {
  const heldAt = iso(NOW - ageMin * 60_000);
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

async function assertOldestLabel(t, { items = [], agents = [], work = [], timelineByAgent = {}, registry = REGISTRY, setup }, expectedRe) {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: `${baseUrl}/?riff=1&calm=1&team=alpha&view=decisions`,
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify([lead("alpha"), lead("sleepy"), ...agents])}})}); },0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", (r) => r.fulfill({ json: registry })],
        ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({ json: { ok: true, projects: { alpha: { currentWave: 1, kickoffCount: 0, held: false }, sleepy: { currentWave: 1, kickoffCount: 0, held: false } }, work } })],
        ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => {
          const m = /\/runner\/agents\/([^/]+)\/timeline/.exec(r.request().url());
          const id = m ? decodeURIComponent(m[1]) : "";
          return r.fulfill({ json: { entries: timelineByAgent[id] ?? [], hasOlder: false } });
        }],
        [/\/runner\/agents\/[^/]+\/input$/, (r) => r.fulfill({ json: { ok: true } })],
      ],
    });
    if (setup) await setup(page);
    const scope = page.getByTestId("decide-asleep-scope");
    await scope.waitFor({ timeout: 10_000 });
    assert.match(await scope.innerText(), expectedRe);
  });
}

test("L6 asleep banner names oldest item across ask, waiting, stopped, and held rows", { skip, timeout: 120_000 }, async (t) => {
  await assertOldestLabel(t, {
    items: [ask("s-ask", 20)],
    agents: [waitingWorker("rn-w", 10), stoppedWorker("rn-s", 5)],
    work: [heldWork("w-h", 15)],
  }, /\(oldest ask \d+m\)/);

  await assertOldestLabel(t, {
    items: [ask("s-ask", 5)],
    agents: [waitingWorker("rn-w", 25), stoppedWorker("rn-s", 10)],
    work: [heldWork("w-h", 15)],
  }, /\(oldest waiting \d+m\)/);

  await assertOldestLabel(t, {
    items: [ask("s-ask", 5)],
    agents: [waitingWorker("rn-w", 10), stoppedWorker("rn-s", 30)],
    work: [heldWork("w-h", 15)],
  }, /\(oldest stopped \d+m\)/);

  await assertOldestLabel(t, {
    items: [ask("s-ask", 5)],
    agents: [waitingWorker("rn-w", 10), stoppedWorker("rn-s", 15)],
    work: [heldWork("w-h", 35)],
  }, /\(oldest held \d+m\)/);
});

test("idea-3596: chat-only asleep project shows oldest ask age; shown asleep project is excluded", { skip, timeout: 120_000 }, async (t) => {
  const chatTs = iso(NOW - 22 * 60_000);
  const chatFence = "```vs:decision\nsummary: Sleepy chat ask?\ndecides: Whether sleepy proceeds\ndo: Proceed\nalt: Wait\n```";
  await assertOldestLabel(t, {
    agents: [{ id: "rn-sleep-chat", title: "sleepy · nap · chat", status: "idle", provider: "codex", cwd: "/workspace/sleepy", updatedAt: chatTs, labels: { team: "sleepy", lane: "nap", role: "worker" } }],
    timelineByAgent: { "rn-sleep-chat": [{ timestamp: chatTs, seqStart: 1, item: { type: "assistant_message", text: chatFence } }] },
  }, /\(oldest ask 2[23]m\)/);

  const twoAsleepRegistry = {
    folders: [{ name: "Sleep", asleep: true }],
    teams: [
      ...REGISTRY.teams,
      { id: "dozy", name: "Dozy", color: "#445566", folder: "Sleep", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "nap", name: "Nap" }] },
    ],
  };
  await assertOldestLabel(t, {
    registry: twoAsleepRegistry,
    items: [ask("s-old", 50), { ...ask("d-new", 12), squad: "dozy" }],
    agents: [lead("dozy")],
    setup: async (page) => {
      await page.getByTestId("boring-decision-pill-sleepy").click();
      await page.getByTestId("boring-decision-squad-sleepy").waitFor({ timeout: 5_000 });
    },
  }, /\(oldest ask 1[23]m\)/);
});
