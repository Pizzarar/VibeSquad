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

const TWO_TEAM_REGISTRY = {
  folders: [],
  teams: [
    ...REGISTRY.teams,
    {
      id: "beta",
      name: "Beta",
      color: "#3b82f6",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "build", name: "Build", code: "bd" },
      ],
    },
  ],
};

const waitingWorker = (id, team, lane, reason) => ({
  id,
  title: `${team} · ${lane} · ${id}`,
  status: "idle",
  provider: "codex",
  cwd: `/workspace/${team}`,
  updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  labels: { team, lane, role: "worker", "needs-you": "pick", "needs-you-reason": reason },
});

async function waitForStream(page) {
  await page.waitForFunction(
    () => window.__esList.some((es) => es.readyState === 1 && typeof es.onmessage === "function" && typeof es.onerror === "function"),
    null,
    { timeout: 5_000 },
  );
}

async function emitRoster(page, agents) {
  await waitForStream(page);
  await page.evaluate((list) => window.__emitRoster(list), agents);
}

async function emitError(page) {
  await waitForStream(page);
  await page.evaluate(() => window.__emitError());
}

async function openPhoneWithControlledStream(t, { path, agents = [], registry = REGISTRY, localTeam = null, timelineByAgent = {} }, body) {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + path,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");${localTeam ? `localStorage.setItem("vs.team", ${JSON.stringify(localTeam)});` : ""}
        window.__esList = [];
        window.__emitRoster = (agents) => {
          const open = window.__esList.filter((es) => es.readyState === 1 && typeof es.onmessage === "function");
          if (!open.length) throw new Error("emitRoster called before EventSource connected");
          for (const es of open) {
            es.onmessage({ data: JSON.stringify({ kind: "connected" }) });
            es.onmessage({ data: JSON.stringify({ kind: "roster", agents }) });
          }
        };
        window.__emitError = () => {
          const open = window.__esList.filter((es) => es.readyState === 1 && typeof es.onerror === "function");
          if (!open.length) throw new Error("emitError called before EventSource connected");
          for (const es of open) {
            es.readyState = 2;
            es.onerror(new Event("error"));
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
        ["**/api/teams", (r) => r.fulfill({ json: registry })],
        ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({ json: { ok: true, projects: Object.fromEntries(registry.teams.map((tm) => [tm.id, { currentWave: 1, kickoffCount: 0, held: false }])), work: [] } })],
        ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
        [/\/runner\/agents\/([^/]+)\/timeline\?/, (r) => {
          const m = /\/runner\/agents\/([^/]+)\/timeline\?/.exec(r.request().url());
          const id = m?.[1] ?? "";
          return r.fulfill({ json: { entries: timelineByAgent[id] ?? [], hasOlder: false } });
        }],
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
    await emitRoster(page, agents);
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 5_000 });
    assert.match(await page.getByTestId("phone-worker-head").innerText(), /alpha · main · rn-al/i);
  });
});

test("L3 phone deep link: missing worker in known project opens Overlord chat only after roster loads", { skip, timeout: 60_000 }, async (t) => {
  const agents = [lead("alpha"), runningWorker("rn-other", "alpha", "main")];
  await openPhoneWithControlledStream(t, { path: "/?riff=1&calm=1&team=alpha&agent=rn-missing", agents }, async (page) => {
    await page.getByText("Loading…").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByText("That worker isn't running anymore.").count(), 0);
    assert.equal(await page.getByTestId("phone-worker-finished-note").count(), 0);
    await emitRoster(page, agents);
    await page.getByTestId("phone-worker-finished-note").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");
    assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true");
    assert.equal(await page.getByText("That worker isn't running anymore.").count(), 0);
  });
});

test("L3 phone deep link: failed roster stream does not stay on Loading… forever", { skip, timeout: 60_000 }, async (t) => {
  await openPhoneWithControlledStream(t, { path: "/?riff=1&calm=1&team=alpha&agent=rn-al" }, async (page) => {
    await page.getByText("Loading…").waitFor({ timeout: 5_000 });
    await emitError(page);
    await page.getByText("That worker isn't running anymore.").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByText("Loading…").count(), 0);
  });
});

test("idea-3612: finished worker link with known project opens that project's Overlord chat with a note, even if another project was selected", { skip, timeout: 60_000 }, async (t) => {
  const agents = [lead("alpha"), lead("beta"), runningWorker("rn-other", "alpha", "main")];
  const timelineByAgent = {
    "lead-alpha": [{ timestamp: new Date().toISOString(), seqStart: 1, item: { type: "assistant_message", text: "Alpha Overlord ready" } }],
    "lead-beta": [{ timestamp: new Date().toISOString(), seqStart: 1, item: { type: "assistant_message", text: "Beta Overlord ready" } }],
  };
  await openPhoneWithControlledStream(
    t,
    { path: "/?riff=1&calm=1&team=beta&agent=rn-finished", agents, registry: TWO_TEAM_REGISTRY, localTeam: "alpha", timelineByAgent },
    async (page) => {
      await page.getByText("Loading…").waitFor({ timeout: 5_000 });
      assert.equal(await page.getByTestId("phone-worker-finished-note").count(), 0, "must not flash finished note while roster loads");
      assert.equal(await page.getByText("That worker isn't running anymore.").count(), 0, "must not flash gone message while roster loads");

      await emitRoster(page, agents);
      const note = page.getByTestId("phone-worker-finished-note");
      await note.waitFor({ timeout: 5_000 });
      assert.match(await note.innerText(), /finished/i);
      assert.match(await page.getByTestId("phone-squad-pill").innerText(), /Beta/);
      assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");
      assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true");
      assert.equal(await page.getByText("That worker isn't running anymore.").count(), 0);
      await page.waitForFunction(() => !new URLSearchParams(location.search).has("agent"), null, { timeout: 5_000 });
      assert.equal(await page.evaluate(() => new URLSearchParams(location.search).get("team")), "beta");
      await page.getByText("Beta Overlord ready").waitFor({ timeout: 5_000 });
      assert.equal(await page.getByText("Alpha Overlord ready").count(), 0, "must not render Alpha Overlord chat");
    },
  );
});

test("idea-3612: Back works in one press after a finished worker link and does not bounce back to the dead link", { skip, timeout: 60_000 }, async (t) => {
  const agents = [lead("alpha"), lead("beta")];
  await openPhoneWithControlledStream(
    t,
    { path: "/?riff=1&calm=1&team=alpha", agents, registry: TWO_TEAM_REGISTRY },
    async (page) => {
      await emitRoster(page, agents);
      await page.getByTestId("phone-squad-pill").waitFor({ timeout: 5_000 });
      assert.match(await page.getByTestId("phone-squad-pill").innerText(), /Alpha/);

      // Simulate tapping a Timeline link to a finished worker in Beta.
      await page.evaluate(() => {
        history.pushState(null, "", "/?riff=1&calm=1&team=beta&agent=rn-finished");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await page.getByTestId("phone-worker-finished-note").waitFor({ timeout: 5_000 });
      assert.match(await page.getByTestId("phone-squad-pill").innerText(), /Beta/);
      assert.equal(await page.evaluate(() => new URLSearchParams(location.search).has("agent")), false);

      // Single Back press returns straight to Alpha without bouncing to agent=rn-finished.
      await page.goBack();
      await page.waitForFunction(() => new URLSearchParams(location.search).get("team") === "alpha", null, { timeout: 5_000 });
      await page.waitForTimeout(200);
      assert.equal(await page.evaluate(() => new URLSearchParams(location.search).get("team")), "alpha");
      assert.equal(await page.evaluate(() => new URLSearchParams(location.search).has("agent")), false);
      assert.match(await page.getByTestId("phone-squad-pill").innerText(), /Alpha/);
      assert.equal(await page.getByTestId("phone-worker-finished-note").count(), 0);

      // Forward lands on Beta Overlord, never the dead worker link.
      await page.goForward();
      await page.waitForFunction(() => new URLSearchParams(location.search).get("team") === "beta", null, { timeout: 5_000 });
      await page.waitForTimeout(200);
      assert.equal(await page.evaluate(() => new URLSearchParams(location.search).has("agent")), false);
    },
  );
});

test("idea-3612: finished worker link with known project and no Overlord shows Start Overlord for that project", { skip, timeout: 60_000 }, async (t) => {
  const agents = [lead("alpha")]; // beta has no Overlord running
  await openPhoneWithControlledStream(
    t,
    { path: "/?riff=1&calm=1&team=beta&agent=rn-finished", agents, registry: TWO_TEAM_REGISTRY, localTeam: "alpha" },
    async (page) => {
      await page.getByText("Loading…").waitFor({ timeout: 5_000 });
      await emitRoster(page, agents);
      const empty = page.getByTestId("phone-empty");
      await empty.waitFor({ timeout: 5_000 });
      await page.getByTestId("phone-worker-finished-note").waitFor({ timeout: 5_000 });
      assert.match(await empty.innerText(), /Beta has no Overlord running\./);
      assert.equal(await empty.getByRole("button", { name: "Start Overlord" }).count(), 1);
      assert.match(await page.getByTestId("phone-squad-pill").innerText(), /Beta/);
    },
  );
});

test("idea-3612: unknown project keeps gone message and never opens another project's chat", { skip, timeout: 60_000 }, async (t) => {
  const agents = [lead("alpha"), lead("beta")];
  await openPhoneWithControlledStream(
    t,
    { path: "/?riff=1&calm=1&team=zzz&agent=rn-finished", agents, registry: TWO_TEAM_REGISTRY },
    async (page) => {
      await emitRoster(page, agents);
      await page.getByText("That worker isn't running anymore.").waitFor({ timeout: 5_000 });
      assert.equal(await page.getByTestId("phone-worker-finished-note").count(), 0);
      assert.equal(await page.locator(".drawer-shell").count(), 0);
    },
  );
});

test("idea-3612: link with no team whose worker is gone keeps gone message", { skip, timeout: 60_000 }, async (t) => {
  const agents = [lead("alpha"), lead("beta")];
  await openPhoneWithControlledStream(
    t,
    { path: "/?riff=1&calm=1&agent=rn-finished", agents, registry: TWO_TEAM_REGISTRY },
    async (page) => {
      await page.getByText("Loading…").waitFor({ timeout: 5_000 });
      await emitRoster(page, agents);
      await page.getByText("That worker isn't running anymore.").waitFor({ timeout: 5_000 });
      assert.equal(await page.getByTestId("phone-worker-finished-note").count(), 0);
      assert.equal(await page.locator(".drawer-shell").count(), 0);
    },
  );
});

test("idea-3612: worker opened from Decide keeps gone message and Back to Decide", { skip, timeout: 60_000 }, async (t) => {
  const initialAgents = [lead("alpha"), waitingWorker("rn-wait", "alpha", "main", "Pick A or B")];
  await openPhoneWithControlledStream(
    t,
    { path: "/?riff=1&calm=1&team=alpha", agents: initialAgents, registry: TWO_TEAM_REGISTRY },
    async (page) => {
      await emitRoster(page, initialAgents);
      await page.locator("#shell-v2-phone-tab-needs").click();
      const row = page.getByTestId("decide-waiting-in-chat-rn-wait");
      await row.waitFor({ timeout: 5_000 });
      await row.getByRole("button", { name: /Open chat/ }).click();
      await page.getByTestId("phone-worker-head").waitFor({ timeout: 5_000 });

      // Worker finishes while open from Decide.
      await emitRoster(page, [lead("alpha")]);
      await page.getByText("That worker isn't running anymore.").waitFor({ timeout: 5_000 });
      assert.match(await page.getByTestId("phone-empty").innerText(), /Tap Back to Decide to pick another\./);
      assert.equal(await page.getByTestId("phone-worker-finished-note").count(), 0);

      await page.getByTestId("phone-back-decide").click();
      await page.getByTestId("boring-decision-desk").waitFor({ timeout: 5_000 });
    },
  );
});

test("idea-3612 (Hub457 repro): /?agent=station:timeline without team= opens selected project Overlord with no finished note", { skip, timeout: 60_000 }, async (t) => {
  const agents = [lead("alpha"), lead("beta")];
  const timelineByAgent = {
    "lead-alpha": [{ timestamp: new Date().toISOString(), seqStart: 1, item: { type: "assistant_message", text: "Alpha Overlord for timeline" } }],
    "lead-beta": [{ timestamp: new Date().toISOString(), seqStart: 1, item: { type: "assistant_message", text: "Beta Overlord for timeline" } }],
  };
  await openPhoneWithControlledStream(
    t,
    { path: "/?agent=station:timeline", agents, registry: TWO_TEAM_REGISTRY, localTeam: "alpha", timelineByAgent },
    async (page) => {
      await page.getByText("Loading…").waitFor({ timeout: 5_000 });
      assert.equal(await page.getByText("That worker isn't running anymore.").count(), 0);
      await emitRoster(page, agents);
      await page.getByText("Alpha Overlord for timeline").waitFor({ timeout: 5_000 });
      assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");
      assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true");
      assert.equal(await page.getByTestId("phone-worker-finished-note").count(), 0, "station link must not show finished worker note");
      assert.equal(await page.getByText("That worker isn't running anymore.").count(), 0);
      assert.equal(await page.getByText("Beta Overlord for timeline").count(), 0);
      await page.waitForFunction(() => !new URLSearchParams(location.search).has("agent"), null, { timeout: 5_000 });
    },
  );
});

test("idea-3612: /?team=beta&agent=station:timeline opens Beta Overlord with no finished note and Back does not bounce", { skip, timeout: 60_000 }, async (t) => {
  const agents = [lead("alpha"), lead("beta")];
  const timelineByAgent = {
    "lead-alpha": [{ timestamp: new Date().toISOString(), seqStart: 1, item: { type: "assistant_message", text: "Alpha Overlord for timeline" } }],
    "lead-beta": [{ timestamp: new Date().toISOString(), seqStart: 1, item: { type: "assistant_message", text: "Beta Overlord for timeline" } }],
  };
  await openPhoneWithControlledStream(
    t,
    { path: "/?team=alpha", agents, registry: TWO_TEAM_REGISTRY, timelineByAgent },
    async (page) => {
      await emitRoster(page, agents);
      await page.getByTestId("phone-squad-pill").waitFor({ timeout: 5_000 });
      assert.match(await page.getByTestId("phone-squad-pill").innerText(), /Alpha/);

      await page.evaluate(() => {
        history.pushState(null, "", "/?team=beta&agent=station:timeline");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await page.getByText("Beta Overlord for timeline").waitFor({ timeout: 5_000 });
      assert.match(await page.getByTestId("phone-squad-pill").innerText(), /Beta/);
      assert.equal(await page.getByTestId("phone-worker-finished-note").count(), 0);
      assert.equal(await page.getByText("That worker isn't running anymore.").count(), 0);
      await page.waitForFunction(() => !new URLSearchParams(location.search).has("agent"), null, { timeout: 5_000 });

      await page.goBack();
      await page.waitForFunction(() => new URLSearchParams(location.search).get("team") === "alpha", null, { timeout: 5_000 });
      assert.equal(await page.evaluate(() => new URLSearchParams(location.search).has("agent")), false);
      assert.match(await page.getByTestId("phone-squad-pill").innerText(), /Alpha/);
    },
  );
});

test("idea-3612: station:timeline with known project and no Overlord shows Start Overlord without finished note", { skip, timeout: 60_000 }, async (t) => {
  const agents = [lead("alpha")];
  await openPhoneWithControlledStream(
    t,
    { path: "/?team=beta&agent=station:timeline", agents, registry: TWO_TEAM_REGISTRY, localTeam: "alpha" },
    async (page) => {
      await emitRoster(page, agents);
      const empty = page.getByTestId("phone-empty");
      await empty.filter({ hasText: /Beta has no Overlord running\./ }).waitFor({ timeout: 5_000 });
      assert.equal(await empty.getByRole("button", { name: "Start Overlord" }).count(), 1);
      assert.equal(await page.getByTestId("phone-worker-finished-note").count(), 0);
      assert.equal(await page.getByText("That worker isn't running anymore.").count(), 0);
    },
  );
});

test("idea-3612: station:timeline with unknown project keeps gone message", { skip, timeout: 60_000 }, async (t) => {
  const agents = [lead("alpha"), lead("beta")];
  await openPhoneWithControlledStream(
    t,
    { path: "/?team=zzz&agent=station:timeline", agents, registry: TWO_TEAM_REGISTRY },
    async (page) => {
      await emitRoster(page, agents);
      await page.getByText("That worker isn't running anymore.").waitFor({ timeout: 5_000 });
      assert.equal(await page.getByTestId("phone-worker-finished-note").count(), 0);
      assert.equal(await page.locator(".drawer-shell").count(), 0);
    },
  );
});

test("idea-3612: station:try, station:projects, and station:decide open their own phone screens", { skip, timeout: 60_000 }, async (t) => {
  const agents = [lead("alpha")];
  await openPhoneWithControlledStream(t, { path: "/?team=alpha&agent=station:try", agents, registry: TWO_TEAM_REGISTRY }, async (page) => {
    await page.getByRole("region", { name: "Playable results" }).waitFor({ timeout: 5_000 });
    assert.equal(await page.locator("#shell-v2-phone-tab-try").getAttribute("aria-selected"), "true");
    assert.equal(await page.getByTestId("phone-worker-finished-note").count(), 0);
    assert.equal(await page.getByText("That worker isn't running anymore.").count(), 0);
  });
  await openPhoneWithControlledStream(t, { path: "/?team=alpha&agent=station:projects", agents, registry: TWO_TEAM_REGISTRY }, async (page) => {
    await page.getByRole("region", { name: "Projects" }).waitFor({ timeout: 5_000 });
    assert.equal(await page.locator("#shell-v2-phone-tab-projects").getAttribute("aria-selected"), "true");
    assert.equal(await page.getByTestId("phone-worker-finished-note").count(), 0);
    assert.equal(await page.getByText("That worker isn't running anymore.").count(), 0);
  });
  await openPhoneWithControlledStream(t, { path: "/?team=alpha&agent=station:decide", agents, registry: TWO_TEAM_REGISTRY }, async (page) => {
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 5_000 });
    assert.equal(await page.locator("#shell-v2-phone-tab-needs").getAttribute("aria-selected"), "true");
    assert.equal(await page.getByTestId("phone-worker-finished-note").count(), 0);
    assert.equal(await page.getByText("That worker isn't running anymore.").count(), 0);
  });
});
