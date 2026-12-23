import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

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
  lane: squad === "sleepy" ? "nap" : "main",
  ask: `Ask ${id}?`,
  kind: "yesno",
  decides: `What ${id} decides`,
  lean: `Yes for ${id}`,
  alts: [`Yes for ${id}`, `No for ${id}`],
  ts: Date.now() - 60_000,
  ...extra,
});

const worker = (id, team, lane, reason, extra = {}) => ({
  id,
  title: `${team} · ${lane} · ${id}`,
  status: "idle",
  provider: "codex",
  cwd: `/workspace/${team}`,
  updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  labels: { team, lane, role: "worker", "needs-you": "pick", "needs-you-reason": reason },
  ...extra,
});

const stoppedWorker = (id, team, lane, reason) => ({
  id,
  title: `${team} · ${lane} · ${id}`,
  status: "error",
  lastError: reason,
  provider: "codex",
  cwd: `/workspace/${team}`,
  updatedAt: new Date(Date.now() - 8 * 60_000).toISOString(),
  labels: { team, lane, role: "worker" },
});

const lead = (team) => ({
  id: `lead-${team}`,
  title: `${team} Lead`,
  status: "idle",
  provider: "codex",
  cwd: `/workspace/${team}`,
  labels: { team, lane: "hub", role: "lead" },
});

async function openMockPage(t, { items = [], agents = [], work = [], proposalsByTeam = {}, timelineByAgent = {}, registry = REGISTRY, path = "/?riff=1&calm=1&team=alpha&view=decisions", width = 1440, height = 900, delayTeamsMs = 0 }, body) {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let releaseTeams;
    const teamsGate = delayTeamsMs > 0 ? new Promise((resolve) => { releaseTeams = resolve; }) : null;
    const { page } = await openPage({
      url: baseUrl + path,
      contextOptions: { viewport: { width, height } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})}); },0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", async (r) => {
          if (teamsGate) await teamsGate;
          await r.fulfill({ json: registry });
        }],
        ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({ json: { ok: true, projects: Object.fromEntries(registry.teams.map((tm) => [tm.id, { currentWave: 1, kickoffCount: 0, held: false }])), work } })],
        ["**/__vibesquad/proposals/find*", (r) => {
          const teamId = new URL(r.request().url()).searchParams.get("teamId") ?? "";
          return r.fulfill({ json: { ok: true, items: proposalsByTeam[teamId] ?? [] } });
        }],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items } })],
        [/\/runner\/agents\/([^/]+)\/timeline\?/, (r) => {
          const m = /\/runner\/agents\/([^/]+)\/timeline\?/.exec(r.request().url());
          const entries = timelineByAgent[m?.[1] ?? ""] ?? [];
          return r.fulfill({ json: { entries, hasOlder: false } });
        }],
        [/\/runner\/agents\/([^/]+)\/input$/, (r) => r.fulfill({ json: { ok: true } })],
      ],
    });
    await body(page, { releaseTeams: () => releaseTeams?.() });
  });
}

test("N4 desktop: asleep waiting & stopped workers are hidden with banner count, shown on reveal without changing Decide counts, and Open chat works", { skip, timeout: 120_000 }, async (t) => {
  const items = [ask("a1", "alpha"), ask("s1", "sleepy")];
  const agents = [
    lead("alpha"),
    worker("rn-alpha-w", "alpha", "main", "Alpha pick A or B"),
    stoppedWorker("rn-alpha-err", "alpha", "main", "Alpha crashed"),
    lead("sleepy"),
    worker("rn-sleep-w", "sleepy", "nap", "Sleepy pick A or B"),
    stoppedWorker("rn-sleep-err", "sleepy", "nap", "Sleepy crashed"),
  ];
  await openMockPage(t, { items, agents }, async (page) => {
    const scope = page.getByTestId("decide-asleep-scope");
    await scope.waitFor({ timeout: 10_000 });
    assert.match(await scope.innerText(), /1 ask, 1 waiting worker and 1 stopped worker in asleep projects not shown/);
    assert.equal(await page.getByTestId("decide-waiting-in-chat-count").innerText(), "1");
    assert.equal(await page.getByTestId("decide-waiting-in-chat-rn-sleep-w").count(), 0);
    assert.match(await page.getByTestId("decide-stopped-agents").locator("summary").innerText(), /1 agent stopped with an error/);
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "1 ask needs you");
    assert.match(await page.getByTestId("shell-v2-decide-open").innerText(), /(?<!\d)1(?!\d)/);
    assert.match(await page.getByTestId("shell-v2-rail-decide").innerText(), /(?<!\d)1(?!\d)/);
    assert.equal(await page.getByTestId("boring-decision-pill-sleepy").locator(".boring-decision-pill-count").innerText(), "1");

    await page.getByTestId("decide-show-asleep").click();
    await page.getByTestId("decide-waiting-in-chat-rn-sleep-w").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("decide-asleep-scope").count(), 0);
    await page.getByTestId("decide-asleep-shown-note").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("decide-waiting-in-chat-count").innerText(), "2");
    assert.match(await page.getByTestId("decide-stopped-agents").locator("summary").innerText(), /2 agents stopped with an error/);
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "1 ask needs you", "one count stays awake asks only");
    assert.match(await page.getByTestId("shell-v2-decide-open").innerText(), /(?<!\d)1(?!\d)/, "top tab badge unchanged");
    assert.match(await page.getByTestId("shell-v2-rail-decide").innerText(), /(?<!\d)1(?!\d)/, "rail badge unchanged");
    assert.equal(await page.getByTestId("boring-decision-pill-sleepy").locator(".boring-decision-pill-count").innerText(), "1", "asleep pill count stays asks only");

    // Open chat on the asleep waiting worker opens its chat.
    await page.getByTestId("decide-waiting-in-chat-rn-sleep-w").getByRole("button", { name: /Open chat/ }).click();
    await page.getByTestId("boring-chat-column").waitFor({ timeout: 10_000 });
    assert.match(await page.getByTestId("boring-chat-column").innerText(), /sleepy · nap · rn-sleep-w/i);
  });
});

test("N4 desktop: asleep project with only waiting workers shows banner + pill with count 0, and pill reveals/hides row", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    lead("alpha"),
    lead("sleepy"),
    worker("rn-sleep-only", "sleepy", "nap", "Sleepy only waiting"),
  ];
  await openMockPage(t, { items: [], agents }, async (page) => {
    const scope = page.getByTestId("decide-asleep-scope");
    await scope.waitFor({ timeout: 10_000 });
    assert.match(await scope.innerText(), /1 waiting worker in asleep projects not shown/);
    assert.equal(await page.getByTestId("decide-waiting-in-chat").count(), 0);
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "0 asks need you");
    assert.equal(await page.getByTestId("shell-v2-decide-open").innerText(), "Decide");
    assert.doesNotMatch(await page.getByTestId("shell-v2-rail-decide").innerText(), /\d/);

    const pill = page.getByTestId("boring-decision-pill-sleepy");
    await pill.waitFor({ timeout: 5_000 });
    assert.equal(await pill.locator(".boring-decision-pill-count").innerText(), "0");

    await pill.click();
    await page.getByTestId("decide-waiting-in-chat-rn-sleep-only").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("decide-waiting-in-chat-count").innerText(), "1");
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "0 asks need you");
    await page.getByTestId("decide-asleep-shown-note").waitFor({ timeout: 5_000 });

    await page.getByTestId("decide-hide-asleep").click();
    await page.getByTestId("decide-asleep-scope").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("decide-waiting-in-chat").count(), 0);
  });
});

test("N4 desktop: no duplicate Waiting row when an asleep worker already has a Decide card", { skip, timeout: 120_000 }, async (t) => {
  const items = [ask("s-dup", "sleepy", { asker: { id: "rn-sleep-dup", title: "Sleepy dup" } })];
  const agents = [
    lead("alpha"),
    lead("sleepy"),
    worker("rn-sleep-dup", "sleepy", "nap", "Already has card"),
  ];
  await openMockPage(t, { items, agents }, async (page) => {
    const scope = page.getByTestId("decide-asleep-scope");
    await scope.waitFor({ timeout: 10_000 });
    assert.match(await scope.innerText(), /1 ask in asleep projects not shown/);
    assert.doesNotMatch(await scope.innerText(), /waiting worker/);

    await page.getByTestId("decide-show-asleep").click();
    await page.getByTestId("boring-decision-card-s-dup").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("decide-waiting-in-chat-rn-sleep-dup").count(), 0);
  });
});

test("N4 desktop: jump link to a waiting worker in an asleep project reveals and targets the row", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    lead("alpha"),
    lead("sleepy"),
    worker("rn-sleep-jump", "sleepy", "nap", "Sleepy jump pick"),
  ];
  await openMockPage(t, { items: [], agents, path: "/?riff=1&calm=1&team=sleepy" }, async (page) => {
    const tile = page.getByTestId("shell-v2-build-node-gated").filter({ hasText: "Sleepy jump pick" }).locator("button");
    await tile.waitFor({ timeout: 10_000 });
    await tile.click();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    const row = page.getByTestId("decide-waiting-in-chat-rn-sleep-jump");
    await row.waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("boring-decision-pill-sleepy").getAttribute("aria-pressed"), "true");
    assert.equal(await row.getAttribute("data-targeted"), "true");
  });
});

test("N4 phone: asleep waiting & stopped workers stay hidden until revealed, no duplicate card row, counts unchanged, Open chat works", { skip, timeout: 120_000 }, async (t) => {
  const items = [
    ask("a1", "alpha"),
    ask("s1", "sleepy", { asker: { id: "rn-sleep-dup", title: "Sleepy dup" } }),
  ];
  const agents = [
    lead("alpha"),
    lead("sleepy"),
    worker("rn-sleep-w", "sleepy", "nap", "Phone sleepy waiting"),
    worker("rn-sleep-dup", "sleepy", "nap", "Phone duplicate card"),
    stoppedWorker("rn-sleep-err", "sleepy", "nap", "Phone sleepy error"),
  ];
  await openMockPage(t, { items, agents, width: 390, height: 844, path: "/?riff=1&calm=1&team=alpha" }, async (page) => {
    await page.locator("#shell-v2-phone-tab-needs").click();
    const scope = page.getByTestId("decide-asleep-scope");
    await scope.waitFor({ timeout: 10_000 });
    assert.match(await scope.innerText(), /1 ask, 1 waiting worker and 1 stopped worker in asleep projects not shown/);
    assert.equal(await page.getByTestId("decide-waiting-in-chat").count(), 0);
    assert.equal(await page.getByTestId("decide-stopped-agents").count(), 0);
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "1 ask needs you");
    assert.match(await page.locator("#shell-v2-phone-tab-needs").innerText(), /(?<!\d)1(?!\d)/);

    await page.getByTestId("decide-show-asleep").click();
    await page.getByTestId("decide-waiting-in-chat-rn-sleep-w").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("decide-waiting-in-chat-count").innerText(), "1");
    assert.equal(await page.getByTestId("decide-waiting-in-chat-rn-sleep-dup").count(), 0, "duplicate suppressed in asleep project on phone");
    assert.match(await page.getByTestId("decide-stopped-agents").locator("summary").innerText(), /1 agent stopped with an error/);
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "1 ask needs you");
    assert.match(await page.locator("#shell-v2-phone-tab-needs").innerText(), /(?<!\d)1(?!\d)/);

    await page.getByTestId("decide-waiting-in-chat-rn-sleep-w").getByRole("button", { name: /Open chat/ }).click();
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    assert.match(await page.getByTestId("phone-worker-head").innerText(), /sleepy · nap · rn-sleep-w/i);
  });
});

test("N4 phone: only waiting worker in asleep project shows banner and pill with count 0", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    lead("alpha"),
    lead("sleepy"),
    worker("rn-sleep-only", "sleepy", "nap", "Phone only waiting"),
  ];
  await openMockPage(t, { items: [], agents, width: 390, height: 844, path: "/?riff=1&calm=1&team=alpha" }, async (page) => {
    await page.locator("#shell-v2-phone-tab-needs").click();
    const scope = page.getByTestId("decide-asleep-scope");
    await scope.waitFor({ timeout: 10_000 });
    assert.match(await scope.innerText(), /1 waiting worker in asleep projects not shown/);
    assert.equal(await page.getByTestId("decide-waiting-in-chat").count(), 0);
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "0 asks need you");
    const pill = page.getByTestId("boring-decision-pill-sleepy");
    await pill.waitFor({ timeout: 5_000 });
    assert.equal(await pill.locator(".boring-decision-pill-count").innerText(), "0");
    await pill.click();
    await page.getByTestId("decide-waiting-in-chat-rn-sleep-only").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("decide-waiting-in-chat-count").innerText(), "1");
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "0 asks need you");
  });
});

test("N3 phone: unknown ?team= with ?agent= shows not-running message instead of another project chat", { skip, timeout: 120_000 }, async (t) => {
  const agents = [lead("alpha"), lead("beta"), worker("rn-beta", "beta", "build", "Beta build wait")];

  // Unknown team even when agent exists in another project (beta).
  await openMockPage(t, { items: [], agents, width: 390, height: 844, path: "/?riff=1&calm=1&team=zzz&agent=rn-beta" }, async (page) => {
    const empty = page.getByTestId("phone-empty");
    await empty.waitFor({ timeout: 10_000 });
    assert.match(await empty.innerText(), /That worker isn't running anymore\./);
    assert.equal(await page.locator(".drawer-shell").count(), 0);
  });

  // Unknown team with non-existent agent.
  await openMockPage(t, { items: [], agents, width: 390, height: 844, path: "/?riff=1&calm=1&team=zzz&agent=ghost" }, async (page) => {
    const empty = page.getByTestId("phone-empty");
    await empty.waitFor({ timeout: 10_000 });
    assert.match(await empty.innerText(), /That worker isn't running anymore\./);
    assert.equal(await page.locator(".drawer-shell").count(), 0);
  });

  // Known team and no-team links keep working as before.
  await openMockPage(t, { items: [], agents, width: 390, height: 844, path: "/?riff=1&calm=1&agent=rn-beta" }, async (page) => {
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    assert.match(await page.getByTestId("phone-worker-head").innerText(), /beta · build · rn-beta/i);
  });
  await openMockPage(t, { items: [], agents, width: 390, height: 844, path: "/?riff=1&calm=1&team=alpha&agent=rn-beta" }, async (page) => {
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    assert.match(await page.getByTestId("phone-worker-head").innerText(), /beta · build · rn-beta/i);
  });
});

test("N3 phone: deep link waits for /api/teams before calling a team unknown", { skip, timeout: 120_000 }, async (t) => {
  const agents = [lead("alpha"), lead("beta"), worker("rn-beta", "beta", "build", "Beta build wait")];

  await openMockPage(t, { items: [], agents, width: 390, height: 844, path: "/?riff=1&calm=1&team=zzz&agent=rn-beta", delayTeamsMs: 5000 }, async (page, { releaseTeams }) => {
    const empty = page.getByTestId("phone-empty");
    await empty.waitFor({ timeout: 10_000 });
    assert.match(await empty.innerText(), /Loading…/);
    assert.doesNotMatch(await empty.innerText(), /That worker isn't running anymore\./);
    releaseTeams();
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-empty"]')?.textContent?.includes("That worker isn't running anymore."), { timeout: 10_000 });
  });

  await openMockPage(t, { items: [], agents, width: 390, height: 844, path: "/?riff=1&calm=1&team=beta&agent=rn-beta", delayTeamsMs: 5000 }, async (page, { releaseTeams }) => {
    const empty = page.getByTestId("phone-empty");
    await empty.waitFor({ timeout: 10_000 });
    assert.match(await empty.innerText(), /Loading…/);
    releaseTeams();
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    await page.locator(".drawer-shell").waitFor({ timeout: 10_000 });
    assert.match(await page.getByTestId("phone-worker-head").innerText(), /beta · build · rn-beta/i);
  });
});

const SLEEPY_CHAT_FENCE = "```vs:decision\nsummary: Sleepy chat ask?\ndecides: Whether sleepy should proceed\ndo: Proceed\nalt: Wait\n```";
const SLEEPY_CHAT_TS = new Date(Date.now() - 120_000).toISOString();
const SLEEPY_PROPOSAL = {
  laneId: "nap",
  authorizationState: "none",
  proposal: {
    id: "prop-sleepy-1",
    title: "Sleepy proposal",
    status: "open",
    revision: 1,
    promise: { kind: "deliver", direction: "Ship sleepy thing" },
  },
};
const chatOnlyWorker = (id, team, lane, extraLabels = {}) => ({
  id,
  title: `${team} · ${lane} · ${id}`,
  status: "idle",
  provider: "codex",
  cwd: `/workspace/${team}`,
  updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  labels: { team, lane, role: "worker", ...extraLabels },
});

test("asleep scope banner & pill: unlogged chat ask only", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    lead("alpha"),
    lead("sleepy"),
    chatOnlyWorker("rn-sleep-chat", "sleepy", "nap"),
  ];
  const timelineByAgent = {
    "rn-sleep-chat": [{ timestamp: SLEEPY_CHAT_TS, seqStart: 1, item: { type: "assistant_message", text: SLEEPY_CHAT_FENCE } }],
  };
  await openMockPage(t, { items: [], agents, timelineByAgent }, async (page) => {
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    const pill = page.getByTestId("boring-decision-pill-sleepy");
    await pill.waitFor({ timeout: 10_000 });
    assert.equal(await pill.locator(".boring-decision-pill-count").innerText(), "1");
    assert.equal(await pill.getAttribute("aria-label"), "Sleepy, 1 open");
    const scope = page.getByTestId("decide-asleep-scope");
    await scope.waitFor({ timeout: 10_000 });
    assert.match(await scope.innerText(), /Awake projects only · 1 ask in asleep projects not shown/);
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "0 asks need you");
    await page.getByTestId("decide-show-asleep").click();
    await page.locator('[data-testid^="decide-chat-ask-"][data-project-id="sleepy"]').waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("decide-asleep-scope").count(), 0);
  });
});

test("asleep scope banner & pill: proposal only", { skip, timeout: 120_000 }, async (t) => {
  const agents = [lead("alpha"), lead("sleepy")];
  await openMockPage(t, { items: [], agents, proposalsByTeam: { sleepy: [SLEEPY_PROPOSAL] } }, async (page) => {
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    const pill = page.getByTestId("boring-decision-pill-sleepy");
    await pill.waitFor({ timeout: 10_000 });
    assert.equal(await pill.locator(".boring-decision-pill-count").innerText(), "1");
    assert.equal(await pill.getAttribute("aria-label"), "Sleepy, 1 open");
    const scope = page.getByTestId("decide-asleep-scope");
    await scope.waitFor({ timeout: 10_000 });
    assert.match(await scope.innerText(), /Awake projects only · 1 ask in asleep projects not shown/);
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "0 asks need you");
  });
});

test("asleep scope banner & pill: logged decision plus unlogged chat ask", { skip, timeout: 120_000 }, async (t) => {
  const items = [ask("s1", "sleepy")];
  const agents = [
    lead("alpha"),
    lead("sleepy"),
    chatOnlyWorker("rn-sleep-chat", "sleepy", "nap"),
  ];
  const timelineByAgent = {
    "rn-sleep-chat": [{ timestamp: SLEEPY_CHAT_TS, seqStart: 1, item: { type: "assistant_message", text: SLEEPY_CHAT_FENCE } }],
  };
  await openMockPage(t, { items, agents, timelineByAgent }, async (page) => {
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    const pill = page.getByTestId("boring-decision-pill-sleepy");
    await pill.waitFor({ timeout: 10_000 });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="boring-decision-pill-sleepy"] .boring-decision-pill-count')?.textContent === "2",
      { timeout: 10_000 },
    );
    assert.equal(await pill.getAttribute("aria-label"), "Sleepy, 2 open");
    const scope = page.getByTestId("decide-asleep-scope");
    await scope.waitFor({ timeout: 10_000 });
    assert.match(await scope.innerText(), /Awake projects only · 2 asks in asleep projects not shown/);
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "0 asks need you");
  });
});

test("asleep scope Show them: picks first asleep project with an unlogged chat ask over a waiting-only project", { skip, timeout: 120_000 }, async (t) => {
  const registry = {
    folders: [{ name: "Sleep", asleep: true }],
    teams: [
      ...REGISTRY.teams,
      {
        id: "sleepy2",
        name: "Sleepy Two",
        color: "#445566",
        folder: "Sleep",
        paths: [],
        lanes: [
          { id: "hub", name: "Hub", hub: true },
          { id: "nap2", name: "Nap2" },
        ],
      },
    ],
  };
  const agents = [
    lead("alpha"),
    lead("sleepy"),
    worker("rn-sleep-wait", "sleepy", "nap", "Sleepy waiting only"),
    lead("sleepy2"),
    chatOnlyWorker("rn-sleep2-chat", "sleepy2", "nap2"),
  ];
  const timelineByAgent = {
    "rn-sleep2-chat": [{ timestamp: SLEEPY_CHAT_TS, seqStart: 1, item: { type: "assistant_message", text: SLEEPY_CHAT_FENCE } }],
  };
  await openMockPage(t, { registry, items: [], agents, timelineByAgent }, async (page) => {
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="boring-decision-pill-sleepy2"] .boring-decision-pill-count')?.textContent === "1",
      { timeout: 10_000 },
    );
    const scope = page.getByTestId("decide-asleep-scope");
    await scope.waitFor({ timeout: 10_000 });
    assert.match(await scope.innerText(), /Awake projects only · 1 ask and 1 waiting worker in asleep projects not shown/);
    await page.getByTestId("decide-show-asleep").click();
    // Should reveal "sleepy2" (has unlogged chat ask), not fall back to "sleepy" (waiting worker only).
    const chatCard = page.locator('[data-testid^="decide-chat-ask-"][data-project-id="sleepy2"]');
    await chatCard.waitFor({ timeout: 10_000 });
    assert.equal(await chatCard.getAttribute("data-revealed"), "true");
  });
});
