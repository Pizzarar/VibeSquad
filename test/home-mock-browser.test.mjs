import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  computePortfolioSpend,
  computePromisedProgress,
  formatWaitingDuration,
  homeLimitsRows,
  recentAwayEntries,
} from "../src/homePortfolio.ts";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const shotsDir = process.env.VS_TEST_HOME_MOCK_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "hub-mock-home");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

// --- Unit tests for new pure helpers ---

test("computePromisedProgress computes percentage from real promises and falls back to null when absent", () => {
  assert.deepEqual(computePromisedProgress(null), { pct: null, done: 0, total: 0 });
  assert.deepEqual(computePromisedProgress({ projects: {}, work: [] }), { pct: null, done: 0, total: 0 });
  const result = computePromisedProgress({
    projects: {},
    work: [
      { workId: "w1", project: "alpha", lane: "core", state: "done" },
      { workId: "w2", project: "alpha", lane: "core", state: "active" },
    ],
    promises: [
      { project: "alpha", lane: "core", proposalId: "p1", landing: "landed" },
      { project: "alpha", lane: "core", proposalId: "p2", workIds: ["w1"] },
      { project: "alpha", lane: "core", proposalId: "p3", workIds: ["w2"] },
      { project: "alpha", lane: "core", proposalId: "p4", state: "planned" },
    ],
  });
  assert.deepEqual(result, { pct: 50, done: 2, total: 4 });
});

test("computePortfolioSpend sums recorded work spend and falls back to agentSpend or null", () => {
  assert.equal(computePortfolioSpend(null), null);
  assert.equal(computePortfolioSpend({ projects: {}, work: [{ workId: "w1", project: "a", lane: "a", state: "active" }] }), null);
  assert.equal(
    computePortfolioSpend({
      projects: {},
      work: [
        { workId: "w1", project: "a", lane: "a", state: "done", spend: { usd: 1.5 } },
        { workId: "w2", project: "b", lane: "b", state: "active", spend: { usd: 2.25 } },
      ],
    }),
    3.75,
  );
  assert.equal(
    computePortfolioSpend({
      projects: { a: { agentSpend: [{ agent: "x", usd: 4.2 }] } },
      work: [],
    }),
    4.2,
  );
});

test("recentAwayEntries flattens and sorts digest changes newest first", () => {
  assert.deepEqual(recentAwayEntries(null), []);
  const digest = {
    since: "2026-12-22T00:00:00.000Z",
    generatedAt: "2026-12-23T00:00:00.000Z",
    studioBudget: null,
    projects: [
      {
        projectId: "alpha",
        name: "Alpha",
        playable: [],
        decisions: { openCount: 0, recentCount: 0 },
        status: { posture: null, asleep: false, held: false, blockedCount: 0, budgetTracked: false, budget: "", stoppedAtBudget: null },
        changes: [
          {
            plan: null,
            entries: [
              { kind: "pass", at: "2026-12-22T10:00:00.000Z", text: "Older check passed" },
              { kind: "merge", at: "2026-12-22T12:00:00.000Z", text: "Newer change merged" },
            ],
          },
        ],
      },
    ],
  };
  const rows = recentAwayEntries(digest, 5);
  assert.deepEqual(rows.map(r => r.text), ["Newer change merged", "Older check passed"]);
});

test("formatWaitingDuration formats valid elapsed waits and returns null for invalid input", () => {
  const now = Date.parse("2026-12-23T18:00:00.000Z");
  assert.equal(formatWaitingDuration(null, now), null);
  assert.equal(formatWaitingDuration(now + 1000, now), null);
  assert.equal(formatWaitingDuration(now - 20_000, now), "just now");
  assert.equal(formatWaitingDuration(now - 45 * 60_000, now), "45m");
  assert.equal(formatWaitingDuration(now - 125 * 60_000, now), "2h 5m");
  assert.equal(formatWaitingDuration(now - 2 * 86_400_000, now), "2d");
});

test("homeLimitsRows picks tightest active limit bar per provider and skips off/uninstalled", () => {
  const rows = homeLimitsRows([
    {
      id: "alpha",
      label: "Provider A",
      status: "near cap",
      bars: [
        { kind: "limit", window: "weekly", leftPct: 65, leftText: "65% left", resetText: "resets 3d", stale: false },
        { kind: "limit", window: "5h", leftPct: 14, leftText: "14% left", resetText: "resets 2h", stale: false },
      ],
    },
    {
      id: "beta",
      label: "Provider B",
      status: "ok",
      bars: [{ kind: "limit", window: "weekly", leftPct: 38, leftText: "38% left", resetText: "resets 5d", stale: false }],
    },
    {
      id: "gamma",
      label: "Provider C",
      status: "ok",
      bars: [{ kind: "limit", window: "weekly", leftPct: 82, leftText: "82% left", resetText: "resets 6d", stale: false }],
    },
    {
      id: "off",
      label: "Disabled",
      status: "off",
      bars: [{ kind: "limit", window: "5h", leftPct: 5, leftText: "5% left", resetText: "", stale: false }],
    },
  ]);
  assert.deepEqual(
    rows.map(r => [r.id, r.leftPct, r.tone]),
    [["alpha", 14, "pink"], ["beta", 38, "amber"], ["gamma", 82, "mint"]],
  );
});

// --- Contrast helper ---

async function resolveRgba(locator, prop) {
  return locator.evaluate((el, cssProp) => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d");
    const sample = color => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "rgba(0, 0, 0, 0)";
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return { r, g, b, a: a / 255 };
    };
    if (cssProp === "color") return sample(getComputedStyle(el).color);
    let cur = el;
    while (cur) {
      const bg = getComputedStyle(cur).backgroundColor;
      if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") {
        const parsed = sample(bg);
        if (parsed.a > 0) return parsed;
      }
      cur = cur.parentElement;
    }
    return { r: 0, g: 0, b: 0, a: 1 };
  }, prop);
}

// --- Synthetic fixtures (no mock sample names/numbers/times) ---

const NOW = Date.now();
const SYNTHETIC_TEAMS = {
  ok: true,
  revision: "home-mock-test",
  folders: [],
  teams: [
    {
      id: "alpha",
      name: "AlphaApp",
      color: "#9b72e8",
      paths: [],
      lanes: [
        { id: "core", name: "Core engine" },
        { id: "ui", name: "Layout pass" },
        { id: "docs", name: "Guide draft" },
      ],
    },
    {
      id: "beta",
      name: "BetaTool",
      color: "#4fd6cf",
      paths: [],
      lanes: [
        { id: "sync", name: "Sync worker" },
        { id: "cli", name: "CLI flags" },
      ],
    },
    {
      id: "gamma",
      name: "GammaSite",
      color: "#ffc46c",
      paths: [],
      lanes: [{ id: "site", name: "Landing page" }],
    },
  ],
};

function makeRoutes({ empty = false } = {}) {
  const decisions = empty ? [] : [
    {
      id: "dec-alpha-1",
      squad: "alpha",
      squadName: "AlphaApp",
      lane: "core",
      kind: "yesno",
      ask: "Enable background indexing for the next preview build?",
      decides: "Changes tonight's preview build.",
      lean: "Yes",
      alts: ["No"],
      ts: NOW - 35 * 60_000,
      source: "log",
    },
    {
      id: "dec-beta-1",
      squad: "beta",
      squadName: "BetaTool",
      lane: "sync",
      kind: "answer",
      ask: "Retry interval for offline sync?",
      decides: "Sets backoff timing.",
      lean: "30s",
      alts: ["60s"],
      ts: NOW - 10 * 60_000,
      source: "log",
    },
  ];
  const scheduler = empty
    ? { projects: {}, work: [], promises: [] }
    : {
        projects: {
          alpha: { project: "alpha", held: false, waveNumber: 3 },
          beta: { project: "beta", held: false, waveNumber: 1 },
        },
        work: [
          { workId: "w-1", project: "alpha", lane: "core", state: "done", spend: { usd: 2.4 } },
          { workId: "w-2", project: "alpha", lane: "ui", state: "active", spend: { usd: 3.15 } },
          { workId: "w-3", project: "beta", lane: "sync", state: "active", spend: { usd: 1.25 } },
        ],
        promises: [
          { project: "alpha", lane: "core", proposalId: "pr-1", landing: "landed" },
          { project: "alpha", lane: "ui", proposalId: "pr-2", workIds: ["w-2"] },
          { project: "beta", lane: "sync", proposalId: "pr-3", workIds: ["w-3"] },
          { project: "gamma", lane: "site", proposalId: "pr-4", state: "planned" },
        ],
      };
  const digest = empty
    ? { since: new Date(NOW - 3600_000).toISOString(), generatedAt: new Date(NOW).toISOString(), studioBudget: null, projects: [] }
    : {
        since: new Date(NOW - 3600_000).toISOString(),
        generatedAt: new Date(NOW).toISOString(),
        studioBudget: null,
        projects: [
          {
            projectId: "alpha",
            name: "AlphaApp",
            status: { posture: "push", asleep: false, held: false, blockedCount: 0, running: true, budgetTracked: true, budget: "$5.55", stoppedAtBudget: false },
            playable: [
              { kind: "version", versionId: "v-a1", label: "Preview build A", status: "ready", createdAt: new Date(NOW - 3600_000).toISOString(), href: "about:blank", reviewPosition: null, contextRefs: [], evidence: [], verdicts: [], rejectHistory: [], noteCount: 1 },
            ],
            changes: [{ plan: null, entries: [
              { kind: "merge", at: new Date(NOW - 1800_000).toISOString(), text: "Folder grouping landed" },
              { kind: "pass", at: new Date(NOW - 3600_000).toISOString(), text: "Layout check passed" },
            ] }],
            decisions: { openCount: 1, recentCount: 0 },
          },
          {
            projectId: "beta",
            name: "BetaTool",
            status: { posture: "maintain", asleep: false, held: false, blockedCount: 1, running: true, budgetTracked: true, budget: "$1.25", stoppedAtBudget: false },
            playable: [
              { kind: "version", versionId: "v-b1", label: "Sync test build", status: "ready", createdAt: new Date(NOW - 7200_000).toISOString(), href: "about:blank", reviewPosition: null, contextRefs: [], evidence: [], verdicts: [], rejectHistory: [], noteCount: 0 },
            ],
            changes: [{ plan: null, entries: [
              { kind: "pass", at: new Date(NOW - 900_000).toISOString(), text: "Retry loop blocked on decision" },
            ] }],
            decisions: { openCount: 1, recentCount: 0 },
          },
        ],
      };
  const usage = empty
    ? { providers: [] }
    : {
        providers: [
          { id: "prov-a", label: "AlphaAI", status: "near cap", limits: [{ provider: "prov-a", window: "5h", usedPct: 86, resetsAt: new Date(NOW + 2 * 3600_000).toISOString(), checkedAt: new Date(NOW).toISOString() }] },
          { id: "prov-b", label: "BetaLLM", status: "ok", limits: [{ provider: "prov-b", window: "weekly", usedPct: 62, resetsAt: new Date(NOW + 4 * 86_400_000).toISOString(), checkedAt: new Date(NOW).toISOString() }] },
          { id: "prov-c", label: "GammaGPT", status: "ok", limits: [{ provider: "prov-c", window: "weekly", usedPct: 24, resetsAt: new Date(NOW + 6 * 86_400_000).toISOString(), checkedAt: new Date(NOW).toISOString() }] },
        ],
      };

  return [
    ["**/api/teams", route => route.fulfill({ json: SYNTHETIC_TEAMS })],
    ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, role: "owner", localAccess: "owner" } })],
    ["**/__vibesquad/log", route => route.fulfill({ json: [] })],
    ["**/__vibesquad/decisions", route => route.fulfill({ json: { ok: true, items: decisions, agentsOk: true } })],
    ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
    ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
    ["**/__vibesquad/leave?*", route => route.fulfill({ json: { ok: true, projects: [] } })],
    ["**/__vibesquad/scheduler/**", route => route.fulfill({ json: { ok: true, ...scheduler, events: [], pending: {} } })],
    ["**/__vibesquad/return*", route => route.fulfill({ json: digest })],
    ["**/__vibesquad/providers/usage*", route => route.fulfill({ json: usage })],
  ];
}

// --- Browser tests ---

for (const theme of ["dark", "light"]) {
  test(`Home final-mock renders KPI strip, Start here, 3-col grid, Limits, and meets 4.5:1 contrast (${theme}, 1920x1040)`, { skip }, async t => {
    mkdirSync(shotsDir, { recursive: true });
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        routeHandlers: makeRoutes(),
        url: baseUrl + "/?view=home",
        contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.removeItem("vs.plain"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}));`,
        defaultTimeout: 10_000,
      });

      const home = page.getByTestId("boring-home-view");
      await home.waitFor();
      await page.getByTestId("home-mock-spend").waitFor();
      await home.locator(".home-mock-limit-row").first().waitFor();

      // KPI strip
      assert.equal(await page.getByTestId("home-kpi-decide").locator(".home-mock-kpi-num").innerText(), "2");
      assert.equal(await page.getByTestId("home-kpi-try").locator(".home-mock-kpi-num").innerText(), "2");
      assert.equal(await page.getByTestId("home-kpi-promised").locator(".home-mock-kpi-num").innerText(), "25%");
      assert.equal(await page.getByTestId("home-mock-spend").innerText(), "$6.80 spent");

      // Start here links to Decide only — zero answer buttons on Home
      const start = page.getByTestId("home-start-here");
      assert.equal(await start.locator("button").count(), 1);
      assert.equal(await start.getByRole("button", { name: "Decide", exact: true }).count(), 1);
      assert.equal(await start.getByRole("button", { name: /^(Yes|No|Allow|Deny|Approve)$/i }).count(), 0);

      // 3-column project grid
      const cols = await home.locator(".home-mock-projects-grid").first().evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length);
      assert.equal(cols, 3, "project grid should be 3 columns at 1920x1040");

      // Ready to try, While you were away, Limits populated from real feeds
      assert.equal(await home.getByRole("region", { name: "Ready to try" }).getByRole("link", { name: "Try it" }).count(), 2);
      assert.equal(await home.getByRole("region", { name: "While you were away" }).locator("li").count(), 3);
      assert.equal(await page.getByTestId("home-limits-panel").locator(".home-mock-limit-row").count(), 3);

      // Contrast >= 4.5:1 on key text elements
      const checks = [
        ["kpi decide num", page.getByTestId("home-kpi-decide").locator(".home-mock-kpi-num")],
        ["kpi try num", page.getByTestId("home-kpi-try").locator(".home-mock-kpi-num")],
        ["kpi working num", page.getByTestId("home-kpi-working").locator(".home-mock-kpi-num")],
        ["kpi promised num", page.getByTestId("home-kpi-promised").locator(".home-mock-kpi-num")],
        ["start title", start.locator(".home-mock-start-title")],
        ["start meta", start.locator(".home-mock-start-meta")],
        ["limit pct pink", page.getByTestId("home-limits-panel").locator('[data-tone="pink"] .home-mock-limit-pct')],
        ["limit pct amber", page.getByTestId("home-limits-panel").locator('[data-tone="amber"] .home-mock-limit-pct')],
        ["limit pct mint", page.getByTestId("home-limits-panel").locator('[data-tone="mint"] .home-mock-limit-pct')],
      ];
      for (const [name, locator] of checks) {
        const fg = await resolveRgba(locator, "color");
        const bg = await resolveRgba(locator, "background");
        assert.ok(fg && bg, `colors readable for ${name}`);
        const l1 = (() => {
          const ch = v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * ch(fg.r) + 0.7152 * ch(fg.g) + 0.0722 * ch(fg.b);
        })();
        const l2 = (() => {
          const ch = v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * ch(bg.r) + 0.7152 * ch(bg.g) + 0.0722 * ch(bg.b);
        })();
        const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        assert.ok(ratio >= 4.5, `${theme} ${name} contrast ${ratio.toFixed(2)} < 4.5 (fg=${JSON.stringify(fg)}, bg=${JSON.stringify(bg)})`);
      }

      await page.screenshot({ path: join(shotsDir, `home-mock-${theme}-1920x1040.png`), animations: "disabled" });

      if (theme === "dark") {
        // Also capture plain mode fallback
        await page.evaluate(() => { document.documentElement.dataset.plain = "1"; });
        await page.waitForTimeout(100);
        const tileClip = await home.locator(".home-mock-tile").first().evaluate(el => getComputedStyle(el).clipPath);
        assert.equal(tileClip, "none", "plain mode should remove pixel clip-path on project tiles");
        await page.screenshot({ path: join(shotsDir, "home-mock-plain-1920x1040.png"), animations: "disabled" });
        await page.evaluate(() => { delete document.documentElement.dataset.plain; });
      }

      // Clicking Start here -> Decide navigates to Decide view
      await start.getByRole("button", { name: "Decide", exact: true }).click();
      await page.getByTestId("boring-decisions-view").waitFor();
    });
  });
}

test("Home final-mock shows honest fallbacks when feeds are empty", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRoutes({ empty: true }),
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
      defaultTimeout: 10_000,
    });
    const home = page.getByTestId("boring-home-view");
    await home.waitFor();
    await home.getByText("No limit data yet.").waitFor();
    assert.equal(await page.getByTestId("home-kpi-promised").locator(".home-mock-kpi-num").innerText(), "—");
    assert.equal(await page.getByTestId("home-mock-spend").count(), 0);
    await home.getByText("Nothing needs you right now").waitFor();
    await home.getByText("No recent updates recorded.").waitFor();
  });
});

test("Home with skin OFF keeps the original classic Home layout unchanged", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRoutes(),
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.removeItem("vs.skin"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
      defaultTimeout: 10_000,
    });
    const home = page.getByTestId("boring-home-view");
    await home.waitFor();
    assert.equal(await home.locator(".home-mock-kpi-strip").count(), 0, "mock KPI strip must not render when skin is off");
    assert.equal(await home.locator(".home-mock-start").count(), 0, "Start here card must not render when skin is off");
    assert.deepEqual(await home.getByRole("heading", { level: 2 }).allTextContents(), ["Try", "Projects"]);
  });
});
