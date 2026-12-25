import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { browserSkipReason, closeServer, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import {
  latestDecisionTsByProject,
  PHONE_PROJECT_SORT_KEY,
  phoneProjectNeedsCount,
  projectActivityMs,
  sortPhoneViews,
} from "../src/phoneProjectSort.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const CUSTOM_DIST = process.env.VS_TEST_DIST ? path.resolve(process.env.VS_TEST_DIST) : null;
const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".png": "image/png",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
};

async function serveDir(distDir) {
  const server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    let filePath = path.join(distDir, pathname === "/" ? "index.html" : pathname);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) filePath = path.join(distDir, "index.html");
    res.setHeader("content-type", MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream");
    fs.createReadStream(filePath).on("error", () => { res.statusCode = 404; res.end("Not found"); }).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}`, close: () => closeServer(server) };
}

test("phoneProjectSort pure helpers: order, needs-first, recent, and tie-breaks", () => {
  const mkView = (id, { main = false, needsYou = 0, updatedAt, lastUserMessageAt } = {}) => ({
    team: { id, name: id, color: "#666", paths: [], lanes: [], ...(main ? { main: true } : {}) },
    needsYou,
    members: updatedAt || lastUserMessageAt
      ? [{ agent: { id: `lead-${id}`, updatedAt: updatedAt ?? "", lastUserMessageAt: lastUserMessageAt ?? null, createdAt: "" } }]
      : [],
  });
  const views = [
    mkView("a", { updatedAt: "2026-12-25T10:00:00Z" }),
    mkView("b", { needsYou: 1, updatedAt: "2026-12-25T12:00:00Z" }),
    mkView("c", { main: true, updatedAt: "2026-12-25T09:00:00Z" }),
    mkView("d", { updatedAt: "2026-12-25T11:00:00Z" }),
    mkView("e", { lastUserMessageAt: "2026-12-25T13:00:00Z" }),
  ];
  // My order: Main first, then registry order
  assert.deepEqual(sortPhoneViews(views, "order").map((v) => v.team.id), ["c", "a", "b", "d", "e"]);

  // Needs me first: projects with attention.counts or needsYou > 0 first, keeping My order within each group
  const counts = new Map([["d", 2]]);
  assert.equal(phoneProjectNeedsCount(views[1], counts), 1);
  assert.equal(phoneProjectNeedsCount(views[3], counts), 2);
  assert.deepEqual(sortPhoneViews(views, "needs", counts).map((v) => v.team.id), ["b", "d", "c", "a", "e"]);

  // Recent: max of member timestamps and decision timestamps descending, ties keep My order
  const decisionTs = latestDecisionTsByProject([{ squad: "c", ts: Date.parse("2026-12-25T14:00:00Z") }]);
  assert.equal(projectActivityMs(views[2], decisionTs), Date.parse("2026-12-25T14:00:00Z"));
  assert.deepEqual(sortPhoneViews(views, "recent", counts, decisionTs).map((v) => v.team.id), ["c", "e", "b", "d", "a"]);
});

function makeFifteenProjects(now) {
  const teams = [];
  const agents = [];
  for (let i = 1; i <= 15; i++) {
    const num = String(i).padStart(2, "0");
    const id = `proj-${num}`;
    teams.push({
      id,
      name: `Project ${num}`,
      color: i % 2 === 0 ? "#3b82f6" : "#8b5cf6",
      paths: [],
      lanes: [{ id: "hub", name: "Hub", hub: true }],
      ...(i === 1 ? { main: true } : {}),
    });
    // Distinct activity timestamps so Recent order is deterministic:
    // proj-14 newest, proj-07 second, proj-12 third, then reverse index order.
    let ageMin = 100 + i * 10;
    if (id === "proj-14") ageMin = 1;
    else if (id === "proj-07") ageMin = 2;
    else if (id === "proj-12") ageMin = 3;
    const iso = new Date(now - ageMin * 60_000).toISOString();
    agents.push({
      id: `lead-${id}`,
      title: `Project ${num} Overlord`,
      status: "idle",
      provider: "claude",
      model: "claude-opus-4-6",
      cwd: `/ws/${id}`,
      createdAt: iso,
      updatedAt: iso,
      lastUserMessageAt: id === "proj-14" ? iso : null,
      labels: { team: id, lane: "hub", role: "lead", profile: "claude-opus" },
    });
  }
  // Needs-you decisions on proj-05, proj-11, and proj-15 (so Needs me first puts them at the top in My order).
  const decisions = [
    { id: "ny-00000000000000002001", kind: "yesno", source: "log", ask: "Ship Project 05 slice?", decides: "Merges slice.", lean: "Yes", squad: "proj-05", lane: "hub", ts: now - 5 * 60_000, structured: true, asker: { id: "lead-proj-05", title: "Project 05 Overlord" } },
    { id: "ny-00000000000000002002", kind: "yesno", source: "log", ask: "Ship Project 11 slice?", decides: "Merges slice.", lean: "Yes", squad: "proj-11", lane: "hub", ts: now - 4 * 60_000, structured: true, asker: { id: "lead-proj-11", title: "Project 11 Overlord" } },
    { id: "ny-00000000000000002003", kind: "yesno", source: "log", ask: "Ship Project 15 slice?", decides: "Merges slice.", lean: "Yes", squad: "proj-15", lane: "hub", ts: now - 50 * 60_000, structured: true, asker: { id: "lead-proj-15", title: "Project 15 Overlord" } },
  ];
  return { teams, agents, decisions };
}

async function mountSharedRoutes(page, state, { agents, decisions, now }) {
  await page.route("**/api/teams", async (r) => {
    const req = r.request();
    if (req.method() === "PUT") {
      const body = req.postDataJSON();
      state.puts.push(body);
      if (body.revision && body.revision !== "unknown" && body.revision !== state.revision) {
        return r.fulfill({ status: 409, json: { error: "revision mismatch", teams: state.teams, revision: state.revision } });
      }
      state.teams = body.teams;
      state.seq += 1;
      state.revision = `rev-${state.seq}`;
      return r.fulfill({ json: { ok: true, revision: state.revision, teams: state.teams } });
    }
    return r.fulfill({ json: { folders: [], teams: state.teams, revision: state.revision } });
  });
  await page.route("**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner", hostLabel: "Fixture PC", headless: false, relay: { running: true, connected: true } } }));
  await page.route("**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } }));
  await page.route("**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } }));
  await page.route("**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } }));
  await page.route("**/__vibesquad/providers/usage-limits*", (r) => r.fulfill({ json: { costsPending: false, creditThresholdUsd: 10, providers: [] } }));
  await page.route("**/__vibesquad/providers/usage*", (r) => r.fulfill({ json: { ok: true, limits: [], providers: [], creditThresholdUsd: 10, lanes: [], byRole: [], quotaAlerts: [] } }));
  await page.route("**/__vibesquad/providers/quota-alerts*", (r) => r.fulfill({ json: { quotaAlerts: [], tripwireAlerts: [] } }));
  await page.route("**/__vibesquad/decisions*", (r) => r.fulfill({ json: { ok: true, items: decisions, count: decisions.length, agentsOk: true } }));
  await page.route("**/__vibesquad/proposals/**", (r) => r.fulfill({ json: { ok: true, items: [], stages: {} } }));
  await page.route("**/__vibesquad/scheduler/**", (r) => r.fulfill({ json: { ok: true, projects: {}, work: [] } }));
  await page.route("**/__vibesquad/devices*", (r) => r.fulfill({ json: { ok: true, devices: [] } }));
  await page.route("**/__vibesquad/pair/pending", (r) => r.fulfill({ json: { ok: true, pending: [] } }));
  await page.route(/\/__vibesquad\/(log|inbox|storybook|settings|return|timeline-promises)/, (r) => r.fulfill({ json: { ok: true, cards: [], settings: {}, projects: [], promises: [] } }));
  await page.route(/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: [], hasOlder: false } }));
  void agents;
  void now;
}

const getRowIds = (page) =>
  page.locator('[data-testid="phone-squad-list"] .phone-squad-row').evaluateAll((els) => els.map((e) => e.getAttribute("data-team-id")));

test("phone project menu: sort modes persist, Move up/down shares order with desktop, scrolls above tab bar", { skip, timeout: 120_000 }, async () => {
  const sessionOpts = {
    chromium: pw.chromium,
    exe,
    ...(CUSTOM_DIST ? { ensure: async () => {}, serve: () => serveDir(CUSTOM_DIST) } : {}),
  };

  await withBrowserSession(sessionOpts, async ({ browser, baseUrl }) => {
    for (const vp of [{ width: 360, height: 640 }, { width: 390, height: 844 }]) {
      const now = Date.now();
      const { teams, agents, decisions } = makeFifteenProjects(now);
      const state = { teams: structuredClone(teams), revision: "rev-1", seq: 1, puts: [] };
      const esStub = `window.EventSource = class { constructor(){this.readyState=1;setTimeout(()=>{this.onopen?.();this.onmessage?.({data:JSON.stringify({kind:"connected"})});this.onmessage?.({data:JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})});},20);} close(){this.readyState=2;} };`;
      const initStorage = `localStorage.setItem("vs.skin","final-mock");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.team","proj-01");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark","app.vibe":"boring"}));${esStub}`;

      const ctx = await browser.newContext({ viewport: vp, hasTouch: true, isMobile: true, colorScheme: "dark" });
      try {
        await ctx.addInitScript(initStorage);
        const page = await ctx.newPage();
        await mountSharedRoutes(page, state, { agents, decisions, now });
        await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
        await page.getByTestId("phone-cockpit").waitFor({ timeout: 15_000 });
        await page.locator("#shell-v2-phone-tab-chat").tap();
        await page.getByTestId("phone-squad-pill").tap();
        await page.getByTestId("phone-squad-menu").waitFor({ timeout: 10_000 });

        // 15 projects rendered in My order
        const initialIds = await getRowIds(page);
        assert.equal(initialIds.length, 15, `${vp.width}x${vp.height}: expected 15 rows`);
        assert.deepEqual(initialIds.slice(0, 4), ["proj-01", "proj-02", "proj-03", "proj-04"]);

        // Geometry: menu scrolls inside itself, overscroll contained, never covers bottom tab bar
        const geom = await page.evaluate(() => {
          const menu = document.querySelector('[data-testid="phone-squad-menu"]').getBoundingClientRect();
          const list = document.querySelector('[data-testid="phone-squad-list"]');
          const tabs = document.querySelector(".shell-v2-phone-tabs").getBoundingClientRect();
          const listStyle = getComputedStyle(list);
          const sortBtns = [...document.querySelectorAll(".phone-squad-sort-btn")].map((b) => b.getBoundingClientRect());
          const moveBtns = [...document.querySelectorAll(".phone-squad-move")].map((b) => b.getBoundingClientRect());
          return {
            menuBottom: menu.bottom,
            tabsTop: tabs.top,
            tabsVisible: tabs.height > 0 && tabs.bottom <= window.innerHeight + 1,
            scrollHeight: list.scrollHeight,
            clientHeight: list.clientHeight,
            overscroll: listStyle.overscrollBehaviorY || listStyle.overscrollBehavior,
            minSortH: Math.min(...sortBtns.map((r) => r.height)),
            minMoveW: Math.min(...moveBtns.map((r) => r.width)),
            minMoveH: Math.min(...moveBtns.map((r) => r.height)),
          };
        });
        assert.ok(geom.tabsVisible, `${vp.width}x${vp.height}: tab bar must stay visible`);
        assert.ok(geom.menuBottom <= geom.tabsTop + 0.5, `${vp.width}x${vp.height}: menu bottom (${geom.menuBottom}) must not cover tab bar (${geom.tabsTop})`);
        assert.ok(geom.scrollHeight > geom.clientHeight, `${vp.width}x${vp.height}: 15-item list must scroll (${geom.scrollHeight} > ${geom.clientHeight})`);
        assert.match(geom.overscroll, /contain/, `${vp.width}x${vp.height}: overscroll must be contained`);
        assert.ok(geom.minSortH >= 43.5, `${vp.width}x${vp.height}: sort buttons must be >=44px tall (got ${geom.minSortH})`);
        assert.ok(geom.minMoveW >= 43.5 && geom.minMoveH >= 43.5, `${vp.width}x${vp.height}: move buttons must be >=44x44px (got ${geom.minMoveW}x${geom.minMoveH})`);

        // Main row move buttons are disabled; first non-main row Move up is disabled
        assert.equal(await page.getByTestId("phone-squad-move-up-proj-01").isDisabled(), true);
        assert.equal(await page.getByTestId("phone-squad-move-down-proj-01").isDisabled(), true);
        assert.equal(await page.getByTestId("phone-squad-move-up-proj-02").isDisabled(), true);
        assert.equal(await page.getByTestId("phone-squad-move-down-proj-02").isDisabled(), false);

        // Move proj-03 up -> hits PUT /api/teams (same writer as desktop)
        await page.getByTestId("phone-squad-move-up-proj-03").tap();
        await page.waitForFunction(() => {
          const rows = [...document.querySelectorAll('[data-testid="phone-squad-list"] .phone-squad-row')];
          return rows[1]?.getAttribute("data-team-id") === "proj-03";
        });
        assert.equal(state.puts.length, 1, `${vp.width}x${vp.height}: Move up should persist via PUT /api/teams`);
        assert.deepEqual(state.teams.slice(0, 4).map((t) => t.id), ["proj-01", "proj-03", "proj-02", "proj-04"]);

        // Scroll to the bottom and verify the 15th item is reachable above the tab bar
        const lastRow = page.getByTestId("phone-squad-row-proj-15");
        await lastRow.scrollIntoViewIfNeeded();
        const lastRect = await lastRow.evaluate((el) => ({
          row: el.getBoundingClientRect(),
          tabs: document.querySelector(".shell-v2-phone-tabs").getBoundingClientRect(),
        }));
        assert.ok(lastRect.row.bottom <= lastRect.tabs.top + 0.5, `${vp.width}x${vp.height}: last row must be reachable above tab bar`);

        // Switch to Needs me first -> proj-05, proj-11, proj-15 first, Move buttons hidden
        await page.getByTestId("phone-squad-sort-needs").tap();
        await page.waitForFunction(() => {
          const rows = [...document.querySelectorAll('[data-testid="phone-squad-list"] .phone-squad-row')];
          return rows[0]?.getAttribute("data-team-id") === "proj-05";
        });
        const needsIds = await getRowIds(page);
        assert.deepEqual(needsIds.slice(0, 6), ["proj-05", "proj-11", "proj-15", "proj-01", "proj-03", "proj-02"]);
        assert.equal(await page.locator(".phone-squad-move").count(), 0, "Move buttons hidden in Needs me first");
        assert.equal(await page.evaluate((k) => localStorage.getItem(k), PHONE_PROJECT_SORT_KEY), "needs");

        // Reload and verify Needs me first persists
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.getByTestId("phone-cockpit").waitFor({ timeout: 15_000 });
        await page.getByTestId("phone-squad-pill").tap();
        await page.getByTestId("phone-squad-menu").waitFor({ timeout: 10_000 });
        await page.waitForFunction(() => {
          const rows = [...document.querySelectorAll('[data-testid="phone-squad-list"] .phone-squad-row')];
          return rows[0]?.getAttribute("data-team-id") === "proj-05";
        });
        assert.equal(await page.getByTestId("phone-squad-sort-needs").getAttribute("aria-pressed"), "true");

        // Switch to Recent -> proj-14, proj-07, proj-12 first, Move buttons hidden
        await page.getByTestId("phone-squad-sort-recent").tap();
        const recentIds = await getRowIds(page);
        assert.deepEqual(recentIds.slice(0, 3), ["proj-14", "proj-07", "proj-12"]);
        assert.equal(await page.locator(".phone-squad-move").count(), 0, "Move buttons hidden in Recent");
        assert.equal(await page.evaluate((k) => localStorage.getItem(k), PHONE_PROJECT_SORT_KEY), "recent");

        // Reload and verify Recent persists
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.getByTestId("phone-cockpit").waitFor({ timeout: 15_000 });
        await page.getByTestId("phone-squad-pill").tap();
        await page.getByTestId("phone-squad-menu").waitFor({ timeout: 10_000 });
        assert.equal(await page.getByTestId("phone-squad-sort-recent").getAttribute("aria-pressed"), "true");
        assert.deepEqual((await getRowIds(page)).slice(0, 3), ["proj-14", "proj-07", "proj-12"]);

        // Switch back to My order -> preserves Move up result (proj-03 before proj-02)
        await page.getByTestId("phone-squad-sort-order").tap();
        assert.deepEqual((await getRowIds(page)).slice(0, 4), ["proj-01", "proj-03", "proj-02", "proj-04"]);

        // Verify a desktop context reading the same /api/teams sees the updated order (proj-03 before proj-02)
        const dCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
        try {
          await dCtx.addInitScript(`localStorage.setItem("vs.skin","final-mock");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.team","proj-01");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark","app.vibe":"boring"}));${esStub}`);
          const dPage = await dCtx.newPage();
          await mountSharedRoutes(dPage, state, { agents, decisions, now });
          await dPage.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
          await dPage.locator("[data-rail-project], [data-testid^='home-project-']").first().waitFor({ timeout: 15_000 });
          const desktopOrder = await dPage.evaluate(() => {
            const rail = [...document.querySelectorAll("[data-rail-project]")];
            if (rail.length) return rail.map((el) => el.getAttribute("data-rail-project"));
            const cards = [...document.querySelectorAll(".home-project-card[data-testid^='home-project-']")];
            return cards.map((el) => el.getAttribute("data-testid").replace(/^home-project-/, ""));
          });
          const i3 = desktopOrder.indexOf("proj-03");
          const i2 = desktopOrder.indexOf("proj-02");
          assert.ok(i3 >= 0 && i2 >= 0, `${vp.width}x${vp.height}: desktop must render proj-03 and proj-02 (got ${desktopOrder.slice(0, 6).join(",")})`);
          assert.ok(i3 < i2, `${vp.width}x${vp.height}: desktop must see proj-03 before proj-02 (got ${desktopOrder.slice(0, 6).join(",")})`);
        } finally {
          await dCtx.close();
        }
      } finally {
        await ctx.close();
      }
    }
  });
});
