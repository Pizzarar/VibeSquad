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

const fence = (summary, action = "Deploy", alt = "Hold") =>
  `\`\`\`vs:decision\nsummary: ${summary}\ndecides: Whether to proceed\ndo: ${action}\nalt: ${alt}\n\`\`\``;

const T1 = "2026-12-22T20:00:00.000Z";
const T2 = "2026-12-22T20:05:00.000Z";
const T_BETA = "2026-12-22T20:06:00.000Z";
const ALPHA_REF_1 = `message:rn-worker-alpha/${T1}`;

const INIT_SCRIPT = (agents) => `
  localStorage.setItem("vs.vibePicked","1");
  localStorage.setItem("vs.shell","v2");
  localStorage.setItem("vs.skin","final-mock");
  localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));
  localStorage.setItem("vs.firstRunDone","1");
  window.EventSource = class {
    constructor() {
      setTimeout(() => {
        this.onopen?.();
        this.onmessage?.({ data: JSON.stringify({ kind: "connected" }) });
        this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(agents)} }) });
      }, 0);
    }
    close() {}
  };
`;

const makeAgents = () => [
  { id: "lead-alpha", title: "Alpha Lead", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "hub", role: "lead" } },
  { id: "lead-beta", title: "Beta Lead", status: "idle", provider: "codex", cwd: "/workspace/beta", labels: { team: "beta", lane: "hub", role: "lead" } },
  { id: "rn-worker-alpha", title: "Alpha Worker", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "main", role: "worker" } },
  { id: "rn-worker-beta", title: "Beta Worker", status: "idle", provider: "codex", cwd: "/workspace/beta", labels: { team: "beta", lane: "build", role: "worker" } },
];

// The new look says the count in the page's title bar: "Decide: 1 waiting".
const decideTitle = (page, count) => page.locator(".shell-v2-station-ramp-title").getByText(`Decide: ${count} waiting`, { exact: true }).waitFor({ timeout: 10_000 });

function badgeCountText(locator) {
  return locator.evaluate((el) => {
    const span = el.querySelector(".shell-v2-decide-count, .shell-v2-rail-badge");
    return span ? span.textContent?.trim() ?? "" : "0";
  });
}

function commonRoutes({ decisions, logsByTeam, timelines, onAnswer }) {
  return [
    ["**/api/teams", (r) => r.fulfill({ json: REGISTRY })],
    ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
    ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
    ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
    ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
    [/\/__vibesquad\/log(?:\?|$)/, (r) => {
      const u = new URL(r.request().url());
      const team = u.searchParams.get("team") ?? "";
      return r.fulfill({ json: logsByTeam(team) });
    }],
    [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
    ["**/__vibesquad/bugs/hits*", (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
    ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({
      json: {
        ok: true,
        projects: { alpha: { currentWave: 1, kickoffCount: 0, held: false }, beta: { currentWave: 1, kickoffCount: 0, held: false } },
        work: [],
      },
    })],
    ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
    ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: decisions() } })],
    ["**/__vibesquad/decisions/answer", (r) => onAnswer(r)],
    [/\/runner\/agents\/([^/]+)\/timeline\?/, (r) => {
      const m = /\/runner\/agents\/([^/]+)\/timeline\?/.exec(r.request().url());
      const id = m?.[1] ?? "";
      return r.fulfill({ json: { entries: timelines[id] ?? [], hasOlder: false } });
    }],
  ];
}

// withBrowserSession starts workTimeoutMs after slot acquisition so queue waits never consume the test budget (idea-4522 / idea-4688).
test("idea-3599: Decide badge drops to 0 when an open logged mirror closes while its chat fence remains", { skip }, async (t) => {
  const agents = makeAgents();
  let currentDecisions = [
    {
      id: "ny-alpha-mirror",
      squad: "alpha",
      lane: "main",
      askerId: "rn-worker-alpha",
      asker: { id: "rn-worker-alpha", title: "Alpha Worker", live: true },
      ask: "Deploy cache?",
      decides: "Whether to enable shared cache",
      lean: "Deploy",
      alts: ["Hold"],
      kind: "yesno",
      sourceRef: ALPHA_REF_1,
      ts: NOW - 300_000,
    },
  ];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?riff=1&calm=1&team=alpha&view=decisions",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: INIT_SCRIPT(agents),
      routeHandlers: commonRoutes({
        decisions: () => currentDecisions,
        logsByTeam: () => [],
        timelines: {
          "rn-worker-alpha": [{ timestamp: T1, seqStart: 1, item: { type: "assistant_message", text: fence("Deploy cache?") } }],
        },
        onAnswer: async (r) => {
          const payload = JSON.parse(r.request().postData() || "{}");
          currentDecisions = [];
          await r.fulfill({
            json: {
              ok: true,
              results: payload.answers.map((a) => ({ id: a.id, choice: a.choice, status: "ok" })),
            },
          });
        },
      }),
    });

    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await decideTitle(page, 1);
    const headerBadge = page.getByTestId("shell-v2-decide-open");
    await headerBadge.waitFor({ timeout: 10_000 });
    assert.equal(await badgeCountText(headerBadge), "1", "badge starts at 1 while mirror is open");

    await page.getByTestId("boring-decision-alt-ny-alpha-mirror-0").click();
    await page.getByTestId("boring-decision-send-now-btn").click();

    await page.waitForFunction(() => !document.querySelector('[data-ask-id="ny-alpha-mirror"]'), { timeout: 10_000 });
    await decideTitle(page, 0);
    assert.equal(await page.locator('[data-testid^="decide-chat-ask-"][data-project-id="alpha"]').count(), 0, "One Decide hides closed mirror");
    assert.equal(await badgeCountText(headerBadge), "0", "Decide header badge matches One Decide (0) after mirror closes");
  });
});

test("idea-3599: Decide badge hides a mirror closed before page load via log entries, while keeping same-wording newer ask and other open asks", { skip }, async (t) => {
  const agents = makeAgents();
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { context: ctx1, page } = await openPage({
      url: baseUrl + "/?riff=1&calm=1&team=alpha&view=decisions",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: INIT_SCRIPT(agents),
      routeHandlers: commonRoutes({
        decisions: () => [],
        logsByTeam: (team) => team === "alpha"
          ? [{ ts: iso(NOW - 240_000), type: "needs-you", agent: "rn-worker-alpha", lane: "main", text: "Deploy cache?", refs: [ALPHA_REF_1] }]
          : [],
        timelines: {
          "rn-worker-alpha": [{ timestamp: T1, seqStart: 1, item: { type: "assistant_message", text: fence("Deploy cache?") } }],
        },
        onAnswer: (r) => r.fulfill({ json: { ok: true, results: [] } }),
      }),
    });
    try {
      await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
      await decideTitle(page, 0);
      assert.equal(await page.locator('[data-testid^="decide-chat-ask-"][data-project-id="alpha"]').count(), 0, "One Decide hides pre-closed mirror via log");
      const headerBadge = page.getByTestId("shell-v2-decide-open");
      await headerBadge.waitFor({ timeout: 10_000 });
      assert.equal(await badgeCountText(headerBadge), "0", "Decide header badge hides pre-closed mirror via log");
    } finally {
      await ctx1.close();
    }

    // Also check with: pre-closed ask + newer same-wording ask (different sourceRef) + different open ask in beta.
    const { context: ctx2, page: page2 } = await openPage({
      url: baseUrl + "/?riff=1&calm=1&team=alpha",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: INIT_SCRIPT(agents),
      routeHandlers: commonRoutes({
        decisions: () => [],
        logsByTeam: (team) => team === "alpha"
          ? [{ ts: iso(NOW - 240_000), type: "needs-you", agent: "rn-worker-alpha", lane: "main", text: "Deploy cache?", refs: [ALPHA_REF_1] }]
          : [],
        timelines: {
          "rn-worker-alpha": [
            { timestamp: T1, seqStart: 1, item: { type: "assistant_message", text: fence("Deploy cache?") } },
            { timestamp: T2, seqStart: 2, item: { type: "assistant_message", text: fence("Deploy cache?") } },
          ],
          "rn-worker-beta": [
            { timestamp: T_BETA, seqStart: 1, item: { type: "assistant_message", text: fence("Pick theme?", "Dark", "Light") } },
          ],
        },
        onAnswer: (r) => r.fulfill({ json: { ok: true, results: [] } }),
      }),
    });
    try {
      const headerBadge = page2.getByTestId("shell-v2-decide-open");
      await headerBadge.waitFor({ timeout: 10_000 });
      await page2.waitForFunction(() => document.querySelector('[data-testid="shell-v2-decide-open"]')?.textContent?.includes("2"), { timeout: 10_000 });
      assert.equal(await badgeCountText(headerBadge), "2", "newer same-wording ask + other project ask are both counted");

      // Open One Decide and confirm badge and page agree on 2.
      await headerBadge.click();
      await page2.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
      await decideTitle(page2, 2);
      assert.equal(await badgeCountText(headerBadge), "2");
    } finally {
      await ctx2.close();
    }
  });
});
