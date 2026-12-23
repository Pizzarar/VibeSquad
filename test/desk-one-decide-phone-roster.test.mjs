import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const REGISTRY = {
  folders: [],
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

const runningWorker = (id, team, lane) => ({
  id,
  title: `${team} · ${lane} · ${id}`,
  status: "running",
  provider: "codex",
  cwd: `/workspace/${team}`,
  labels: { team, lane, role: "worker" },
});

async function openPhoneWithControlledStream(t, { path, agents = [] }, body) {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + path,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        window.__esList = [];
        window.__emitRoster = (agents) => {
          for (const es of window.__esList) {
            es.onmessage?.({ data: JSON.stringify({ kind: "connected" }) });
            es.onmessage?.({ data: JSON.stringify({ kind: "roster", agents }) });
          }
        };
        window.__emitError = () => {
          for (const es of window.__esList) {
            es.readyState = 2;
            es.onerror?.(new Event("error"));
          }
        };
        window.EventSource = class {
          constructor() {
            this.readyState = 1;
            window.__esList.push(this);
            setTimeout(() => { this.onopen?.(); }, 0);
          }
          close() { this.readyState = 2; }
        };`,
      routeHandlers: [
        ["**/api/teams", (r) => r.fulfill({ json: REGISTRY })],
        ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({ json: { ok: true, projects: { alpha: { currentWave: 1, kickoffCount: 0, held: false } }, work: [] } })],
        ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: [], hasOlder: false } })],
        [/\/runner\/agents\/[^/]+\/input$/, (r) => r.fulfill({ json: { ok: true } })],
      ],
    });
    await body(page, agents);
  });
}

test("L3 phone deep link: shows Loading… while roster loads, never flashes gone message, then opens worker chat", { skip, timeout: 60_000 }, async (t) => {
  const agents = [lead("alpha"), runningWorker("rn-al", "alpha", "main")];
  await openPhoneWithControlledStream(t, { path: "/?riff=1&calm=1&team=alpha&agent=rn-al", agents }, async (page) => {
    await page.getByText("Loading…").waitFor({ timeout: 5_000 });
    await page.waitForTimeout(300);
    assert.equal(await page.getByText("That worker isn't running anymore.").count(), 0, "must not flash gone message while roster is loading");
    assert.equal(await page.getByText("Loading…").count(), 1);
    await page.evaluate((list) => window.__emitRoster(list), agents);
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 5_000 });
    assert.match(await page.getByTestId("phone-worker-head").innerText(), /alpha · main · rn-al/i);
  });
});

test("L3 phone deep link: unknown worker shows gone message only after roster loads", { skip, timeout: 60_000 }, async (t) => {
  const agents = [lead("alpha"), runningWorker("rn-other", "alpha", "main")];
  await openPhoneWithControlledStream(t, { path: "/?riff=1&calm=1&team=alpha&agent=rn-missing", agents }, async (page) => {
    await page.getByText("Loading…").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByText("That worker isn't running anymore.").count(), 0);
    await page.evaluate((list) => window.__emitRoster(list), agents);
    await page.getByText("That worker isn't running anymore.").waitFor({ timeout: 5_000 });
  });
});

test("L3 phone deep link: failed roster stream does not stay on Loading… forever", { skip, timeout: 60_000 }, async (t) => {
  await openPhoneWithControlledStream(t, { path: "/?riff=1&calm=1&team=alpha&agent=rn-al" }, async (page) => {
    await page.getByText("Loading…").waitFor({ timeout: 5_000 });
    await page.evaluate(() => window.__emitError());
    await page.getByText("That worker isn't running anymore.").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByText("Loading…").count(), 0);
  });
});
