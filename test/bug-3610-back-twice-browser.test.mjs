import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// Regression guard for idea-3610: rapid Back through ?team=… (Timeline without agent=) or ?view=home
// onto a Feature page must land on the Feature page and keep its URL, never falling back to Timeline.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const NOW = Date.now();
const teams = [
  {
    id: "vibesquad",
    name: "VibeSquad",
    color: "#9b72e8",
    paths: ["VibeSquad"],
    lanes: [
      { id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] },
      { id: "core", name: "Core", paths: ["VibeSquad"] },
    ],
  },
];
const agents = [
  {
    id: "rn-vs",
    title: "Overlord",
    status: "idle",
    model: "claude-opus-5-6",
    cwd: "/workspace/VibeSquad",
    provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead" },
  },
  {
    id: "rn-feat",
    title: "Builder alpha",
    status: "running",
    model: "claude-opus-5-6",
    cwd: "/home/x/.vibesquad/worktrees/vibesquad/search-cache",
    provider: "claude",
    createdAt: new Date(NOW - 30 * 60_000).toISOString(),
    updatedAt: new Date(NOW - 60_000).toISOString(),
    labels: { team: "vibesquad", lane: "core", role: "worker", profile: "Implement", feature: "Search cache" },
  },
];

const FEATURE_QUERY = "?team=vibesquad&agent=feature%3Afeat%3Asearch+cache";
const RUNS = 12;

const readScreen = () => {
  if (document.querySelector('[data-testid="boring-home-view"]')) return "home";
  if (document.querySelector('[data-testid="feature-detail-frame"], [data-testid="feature-detail"]')) return "feature";
  if (document.querySelector('#station-tab-timeline[aria-pressed="true"]')) return "timeline";
  if (document.querySelector('[data-testid="boring-decisions-view"]')) return "decide";
  return "other";
};

async function openAt(openPage, baseUrl, startPath) {
  const { page } = await openPage({
    url: null,
    defaultTimeout: 10_000,
    contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
    initScript: `
      for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.skin", "final-mock"], ["vs.firstRunDone", "1"]]) localStorage.setItem(k, v);
      window.EventSource = class {
        constructor() {
          setTimeout(() => {
            this.onopen?.();
            this.onmessage?.({ data: JSON.stringify({ kind: "connected" }) });
            this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(agents)} }) });
          }, 0);
        }
        close() {}
        addEventListener() {}
        removeEventListener() {}
      };
    `,
    routeHandlers: [
      [/\/(__vibesquad|api)\//, (route) => {
        const { pathname } = new URL(route.request().url());
        const json = pathname.endsWith("/teams") ? { teams, folders: [] }
          : pathname.endsWith("/health") ? { ok: true, role: "owner", localAccess: "owner", lanEnabled: false, exposedIps: [] }
          : pathname.endsWith("/first-run/status") ? { ready: true, providers: [], git: { installed: true } }
          : pathname.endsWith("/runner/status") ? { enabled: true }
          : pathname.endsWith("/timeline") ? { entries: [], hasOlder: false }
          : pathname.endsWith("/log") ? []
          : pathname.endsWith("/decisions") ? { ok: true, items: [], agentsOk: true }
          : pathname.endsWith("/inbox") ? { ok: true, cards: [] }
          : pathname.includes("/scheduler/") ? { ok: true, projects: {}, work: [], promises: [], events: [], pending: {} }
          : { ok: true, items: [], projects: [], rooms: [], stages: {} };
        return route.fulfill({ json });
      }],
    ],
  });
  await page.goto(baseUrl + startPath);
  return page;
}

test(`idea-3610: rapid Back through ?team=vibesquad (Timeline) onto Feature lands on Feature and keeps its URL (x${RUNS})`, { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 110_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const fails = [];
    for (let i = 0; i < RUNS; i++) {
      const page = await openAt(openPage, baseUrl, `/${FEATURE_QUERY}`);
      try {
        await page.getByTestId("feature-detail-frame").waitFor();
        await page.evaluate((featureQuery) => {
          history.pushState(null, "", "/?team=vibesquad");
          history.pushState(null, "", "/?view=home");
          history.replaceState(null, "", "/?team=vibesquad");
          window.dispatchEvent(new PopStateEvent("popstate"));
          history.replaceState(null, "", `/${featureQuery}`);
          window.dispatchEvent(new PopStateEvent("popstate"));
        }, FEATURE_QUERY);
        await page.waitForTimeout(300);
        const res = await page.evaluate((fn) => ({ url: location.search, screen: eval(`(${fn})()`) }), readScreen.toString());
        if (res.screen !== "feature" || res.url !== FEATURE_QUERY) fails.push(`#${i}: screen=${res.screen} url=${res.url}`);
      } finally {
        await page.close();
      }
    }
    assert.deepEqual(fails, [], `expected 0/${RUNS} failures, got ${fails.length}/${RUNS}: ${fails.join(", ")}`);
  });
});

test(`idea-3610: rapid Back through ?view=home onto Feature lands on Feature and keeps its URL (x${RUNS})`, { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 110_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const fails = [];
    for (let i = 0; i < RUNS; i++) {
      const page = await openAt(openPage, baseUrl, `/${FEATURE_QUERY}`);
      try {
        await page.getByTestId("feature-detail-frame").waitFor();
        await page.evaluate((featureQuery) => {
          history.pushState(null, "", "/?view=home");
          history.pushState(null, "", "/?view=decisions");
          history.replaceState(null, "", "/?view=home");
          window.dispatchEvent(new PopStateEvent("popstate"));
          history.replaceState(null, "", `/${featureQuery}`);
          window.dispatchEvent(new PopStateEvent("popstate"));
        }, FEATURE_QUERY);
        await page.waitForTimeout(300);
        const res = await page.evaluate((fn) => ({ url: location.search, screen: eval(`(${fn})()`) }), readScreen.toString());
        if (res.screen !== "feature" || res.url !== FEATURE_QUERY) fails.push(`#${i}: screen=${res.screen} url=${res.url}`);
      } finally {
        await page.close();
      }
    }
    assert.deepEqual(fails, [], `expected 0/${RUNS} failures, got ${fails.length}/${RUNS}: ${fails.join(", ")}`);
  });
});

test(`idea-3610: Feature -> Timeline tab -> Home wordmark -> history.back() x2 lands on Feature (x${RUNS})`, { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 110_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const fails = [];
    for (let i = 0; i < RUNS; i++) {
      const page = await openAt(openPage, baseUrl, `/${FEATURE_QUERY}`);
      try {
        await page.getByTestId("feature-detail-frame").waitFor();
        await page.locator("#station-tab-timeline").click();
        await page.locator('#station-tab-timeline[aria-pressed="true"]').waitFor();
        await page.getByTestId("shell-v2-wordmark").click();
        await page.getByTestId("boring-home-view").waitFor();
        await page.evaluate(() => { history.back(); history.back(); });
        await page.waitForTimeout(300);
        const res = await page.evaluate((fn) => ({ url: location.search, screen: eval(`(${fn})()`) }), readScreen.toString());
        if (res.screen !== "feature" || res.url !== FEATURE_QUERY) fails.push(`#${i}: screen=${res.screen} url=${res.url}`);
      } finally {
        await page.close();
      }
    }
    assert.deepEqual(fails, [], `expected 0/${RUNS} failures, got ${fails.length}/${RUNS}: ${fails.join(", ")}`);
  });
});

test("idea-3639: after rapid Back pop lands on Feature, Escape closes chat Tools and keeps the Feature URL", { skip, timeout: 60_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 50_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const page = await openAt(openPage, baseUrl, `/${FEATURE_QUERY}`);
    try {
      await page.getByTestId("feature-detail-frame").waitFor();
      await page.evaluate((featureQuery) => {
        history.pushState(null, "", "/?team=vibesquad");
        history.pushState(null, "", "/?view=home");
        history.replaceState(null, "", "/?team=vibesquad");
        window.dispatchEvent(new PopStateEvent("popstate"));
        history.replaceState(null, "", `/${featureQuery}`);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }, FEATURE_QUERY);
      await page.waitForTimeout(300);
      const before = await page.evaluate((fn) => ({ url: location.search, screen: eval(`(${fn})()`) }), readScreen.toString());
      assert.equal(before.screen, "feature");
      assert.equal(before.url, FEATURE_QUERY);

      const chat = page.locator("#shell-v2-overlord-chat");
      const tools = chat.getByTestId("one-chat-tools-btn");
      const panel = chat.getByTestId("chat-tools-panel");
      await tools.waitFor();
      await tools.click();
      await panel.waitFor();

      await page.keyboard.press("Escape");
      await panel.waitFor({ state: "detached", timeout: 5_000 });
      const after = await page.evaluate((fn) => ({ url: location.search, screen: eval(`(${fn})()`) }), readScreen.toString());
      assert.equal(after.url, FEATURE_QUERY, "Escape closing chat Tools must keep the Feature URL");
      assert.equal(after.screen, "feature", "Escape closing chat Tools must keep the Feature view open");
    } finally {
      await page.close();
    }
  });
});
