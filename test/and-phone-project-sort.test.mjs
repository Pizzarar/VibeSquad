import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { browserSkipReason, closeServer, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { applyFolderOp } from "../server/teams-file.mjs";
import { partitionViews } from "../src/boringFolders.ts";
import {
  decisionCountsByProject,
  groupPhoneViews,
  latestDecisionTsByProject,
  PHONE_PROJECT_SORT_KEY,
  phoneProjectNeedsCount,
  phoneSleepTargetFolder,
  projectActivityMs,
  sortPhoneViews,
} from "../src/phoneProjectSort.ts";
import { mainView } from "../src/projectOrder.ts";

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
  state.patches ??= [];
  await page.route("**/api/teams", async (r) => {
    const req = r.request();
    if (req.method() === "PUT") {
      const body = req.postDataJSON();
      state.puts.push(body);
      if (body.revision && body.revision !== "unknown" && body.revision !== state.revision) {
        return r.fulfill({ status: 409, json: { error: "revision mismatch", teams: state.teams, folders: state.folders ?? [], revision: state.revision } });
      }
      state.teams = body.teams;
      state.seq += 1;
      state.revision = `rev-${state.seq}`;
      return r.fulfill({ json: { ok: true, revision: state.revision, teams: state.teams, folders: state.folders ?? [] } });
    }
    if (req.method() === "PATCH") {
      const body = req.postDataJSON();
      state.patches.push(body);
      if (body.revision && body.revision !== "unknown" && body.revision !== state.revision) {
        return r.fulfill({ status: 409, json: { error: "revision mismatch", teams: state.teams, folders: state.folders ?? [], revision: state.revision } });
      }
      const res = applyFolderOp(body, state.teams, state.folders ?? []);
      if ("status" in res) {
        return r.fulfill({ status: res.status, json: { error: res.error, teams: state.teams, folders: state.folders ?? [], revision: state.revision } });
      }
      state.teams = res.teams;
      state.folders = res.folders;
      state.seq += 1;
      state.revision = `rev-${state.seq}`;
      return r.fulfill({ json: { ok: true, revision: state.revision, teams: state.teams, folders: state.folders } });
    }
    return r.fulfill({ json: { folders: state.folders ?? [], teams: state.teams, revision: state.revision } });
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

test("groupPhoneViews matches PC partitionViews, hides empty Sleep, counts asleep needs, sorts inside each group", () => {
  const mkView = (id, { folder, main = false, needsYou = 0, updatedAt = "" } = {}) => ({
    team: { id, name: id, color: "#666", paths: [], lanes: [], ...(folder ? { folder } : {}), ...(main ? { main: true } : {}) },
    needsYou,
    members: updatedAt ? [{ agent: { id: `lead-${id}`, updatedAt, lastUserMessageAt: null, createdAt: "" } }] : [],
  });
  const folders = [
    { name: "Client Work", asleep: false },
    { name: "Archive", asleep: true },
    { name: "Empty Open", asleep: false },
    { name: "Sleep", asleep: true },
  ];
  const views = [
    mkView("act-1", { updatedAt: "2026-12-25T10:00:00Z" }),
    mkView("cw-a", { folder: "Client Work", updatedAt: "2026-12-25T10:00:00Z" }),
    mkView("main", { main: true, updatedAt: "2026-12-25T09:00:00Z" }),
    mkView("ar-a", { folder: "Archive", updatedAt: "2026-12-25T08:00:00Z" }),
    mkView("ghost", { folder: "Unknown Folder", updatedAt: "2026-12-25T12:00:00Z" }),
    mkView("cw-b", { folder: "Client Work", updatedAt: "2026-12-25T14:00:00Z" }),
    mkView("ar-b", { folder: "Archive", updatedAt: "2026-12-25T15:00:00Z" }),
  ];
  const decisions = [
    { squad: "cw-b", ts: Date.parse("2026-12-25T14:00:00Z") },
    { squad: "ar-b", ts: Date.parse("2026-12-25T15:00:00Z") },
    { squad: "ar-b", ts: Date.parse("2026-12-25T15:05:00Z") },
  ];
  // Awake-only counts map (matches computeDecideCounts omitting asleep projects)
  const awakeCounts = new Map([["act-1", 0], ["main", 0], ["ghost", 1], ["cw-a", 0], ["cw-b", 1]]);
  const decisionTs = latestDecisionTsByProject(decisions);
  const decisionCounts = decisionCountsByProject(decisions);

  // PC partition reference (BoringHome.tsx:693 + :1178)
  const main = mainView(views);
  const pcPart = partitionViews(views.filter((v) => v !== main), folders);
  const byOrder = groupPhoneViews(views, folders, "order", awakeCounts, decisionTs, decisionCounts);
  assert.deepEqual(byOrder.activeViews.map((v) => v.team.id), [main.team.id, ...pcPart.activeViews.map((v) => v.team.id)]);
  assert.deepEqual(byOrder.folderGroups.map((g) => g.folder.name), ["Client Work", "Archive", "Empty Open"]);
  assert.deepEqual(byOrder.folderGroups[0].views.map((v) => v.team.id), ["cw-a", "cw-b"]);
  assert.deepEqual(byOrder.folderGroups[1].views.map((v) => v.team.id), ["ar-a", "ar-b"]);
  assert.equal(byOrder.folderGroups[0].needsYou, 1);
  assert.equal(byOrder.folderGroups[1].needsYou, 2);
  assert.equal(byOrder.folderGroups[2].count, 0);

  // Needs me first sorts inside each group without flattening or hiding folders
  const byNeeds = groupPhoneViews(views, folders, "needs", awakeCounts, decisionTs, decisionCounts);
  assert.deepEqual(byNeeds.activeViews.map((v) => v.team.id), ["ghost", "main", "act-1"]);
  assert.deepEqual(byNeeds.folderGroups.map((g) => g.folder.name), ["Client Work", "Archive", "Empty Open"]);
  assert.deepEqual(byNeeds.folderGroups[0].views.map((v) => v.team.id), ["cw-b", "cw-a"]);
  assert.deepEqual(byNeeds.folderGroups[1].views.map((v) => v.team.id), ["ar-b", "ar-a"]);
  assert.equal(byNeeds.folderGroups[1].needsYou, 2);

  // Recent sorts inside each group independently
  const byRecent = groupPhoneViews(views, folders, "recent", awakeCounts, decisionTs, decisionCounts);
  assert.deepEqual(byRecent.activeViews.map((v) => v.team.id), ["ghost", "act-1", "main"]);
  assert.deepEqual(byRecent.folderGroups[0].views.map((v) => v.team.id), ["cw-b", "cw-a"]);
  assert.deepEqual(byRecent.folderGroups[1].views.map((v) => v.team.id), ["ar-b", "ar-a"]);
  assert.equal(byRecent.folderGroups[1].needsYou, 2);

  // Non-empty Sleep folder stays visible
  const withSleepingProj = [...views, mkView("zz", { folder: "Sleep" })];
  const withSleep = groupPhoneViews(withSleepingProj, folders, "order", awakeCounts, decisionTs, decisionCounts);
  assert.deepEqual(withSleep.folderGroups.map((g) => g.folder.name), ["Client Work", "Archive", "Empty Open", "Sleep"]);
});

function makeFolderFixture(now) {
  const folders = [
    { name: "Client Work", asleep: false },
    { name: "Archive", asleep: true },
    { name: "Sleep", asleep: true },
  ];
  const teams = [
    { id: "proj-main", name: "Main Studio", color: "#8b5cf6", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }], main: true },
    { id: "proj-act-1", name: "Atlas", color: "#3b82f6", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }] },
    { id: "proj-act-2", name: "Beacon", color: "#10b981", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }] },
    { id: "proj-ghost", name: "Drift", color: "#f59e0b", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }], folder: "Ghost" },
    { id: "cw-a", name: "Acme Web", color: "#3b82f6", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }], folder: "Client Work" },
    { id: "cw-b", name: "Northstar App", color: "#8b5cf6", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }], folder: "Client Work" },
    { id: "ar-a", name: "Legacy CLI", color: "#64748b", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }], folder: "Archive" },
    { id: "ar-b", name: "Old Docs", color: "#64748b", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }], folder: "Archive" },
  ];
  const ageById = {
    "proj-main": 90,
    "proj-act-1": 60,
    "proj-act-2": 20,
    "proj-ghost": 40,
    "cw-a": 70,
    "cw-b": 10,
    "ar-a": 120,
    "ar-b": 15,
  };
  const agents = teams.map((t) => {
    const iso = new Date(now - ageById[t.id] * 60_000).toISOString();
    return {
      id: `lead-${t.id}`,
      title: `${t.name} Lead`,
      status: "idle",
      provider: "claude",
      model: "claude-opus-4-6",
      cwd: `/ws/${t.id}`,
      createdAt: iso,
      updatedAt: iso,
      lastUserMessageAt: null,
      labels: { team: t.id, lane: "hub", role: "lead", profile: "claude-opus" },
    };
  });
  const decisions = [
    { id: "ny-00000000000000003001", kind: "yesno", source: "log", ask: "Approve Northstar icon?", decides: "Ships icon.", lean: "Yes", squad: "cw-b", lane: "hub", ts: now - 10 * 60_000, structured: true, asker: { id: "lead-cw-b", title: "Northstar App Lead" } },
    { id: "ny-00000000000000003002", kind: "yesno", source: "log", ask: "Archive old docs?", decides: "Closes repo.", lean: "Yes", squad: "ar-b", lane: "hub", ts: now - 15 * 60_000, structured: true, asker: { id: "lead-ar-b", title: "Old Docs Lead" } },
    { id: "ny-00000000000000003003", kind: "yesno", source: "log", ask: "Keep redirect?", decides: "Preserves links.", lean: "Yes", squad: "ar-b", lane: "hub", ts: now - 12 * 60_000, structured: true, asker: { id: "lead-ar-b", title: "Old Docs Lead" } },
  ];
  return { folders, teams, agents, decisions };
}

test("phone project menu: folders match PC, asleep closed by default with needs count, sort inside groups, empty Sleep hidden", { skip, timeout: 120_000 }, async () => {
  const sessionOpts = {
    chromium: pw.chromium,
    exe,
    ...(CUSTOM_DIST ? { ensure: async () => {}, serve: () => serveDir(CUSTOM_DIST) } : {}),
  };
  const groupIds = (page, sel) =>
    page.locator(`${sel} .phone-squad-row`).evaluateAll((els) => els.map((e) => e.getAttribute("data-team-id")));

  await withBrowserSession(sessionOpts, async ({ browser, baseUrl }) => {
    const now = Date.now();
    const { folders, teams, agents, decisions } = makeFolderFixture(now);
    const state = { folders: structuredClone(folders), teams: structuredClone(teams), revision: "rev-1", seq: 1, puts: [] };
    const esStub = `window.EventSource = class { constructor(){this.readyState=1;setTimeout(()=>{this.onopen?.();this.onmessage?.({data:JSON.stringify({kind:"connected"})});this.onmessage?.({data:JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})});},20);} close(){this.readyState=2;} };`;
    const initStorage = `localStorage.setItem("vs.skin","final-mock");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.team","proj-main");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark","app.vibe":"boring"}));${esStub}`;

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" });
    try {
      await ctx.addInitScript(initStorage);
      const page = await ctx.newPage();
      await mountSharedRoutes(page, state, { agents, decisions, now });
      await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("phone-cockpit").waitFor({ timeout: 15_000 });
      await page.locator("#shell-v2-phone-tab-chat").tap();
      await page.getByTestId("phone-squad-pill").tap();
      await page.getByTestId("phone-squad-menu").waitFor({ timeout: 10_000 });
      await page.getByTestId("phone-squad-folder-needs-archive").waitFor({ timeout: 10_000 });

      // Empty Sleep folder is hidden
      assert.equal(await page.getByTestId("phone-squad-folder-sleep").count(), 0, "empty Sleep folder must be hidden");

      // Active group matches PC partition (main + unfoldered + unknown folder)
      assert.deepEqual(
        await groupIds(page, '[data-testid="phone-squad-group-active"]'),
        ["proj-main", "proj-act-1", "proj-act-2", "proj-ghost"],
      );

      // Open folder is expanded; asleep folder is marked Asleep and closed by default with its needs count
      assert.equal(await page.getByTestId("phone-squad-folder-toggle-client-work").getAttribute("aria-expanded"), "true");
      assert.deepEqual(await groupIds(page, '[data-testid="phone-squad-folder-items-client-work"]'), ["cw-a", "cw-b"]);
      assert.equal(await page.getByTestId("phone-squad-folder-needs-client-work").textContent(), "1");

      assert.equal(await page.getByTestId("phone-squad-folder-archive").getAttribute("data-asleep"), "true");
      assert.equal(await page.getByTestId("phone-squad-folder-toggle-archive").getAttribute("aria-expanded"), "false");
      assert.equal(await page.getByTestId("phone-squad-folder-items-archive").count(), 0, "asleep folder closed by default");
      assert.equal(await page.getByTestId("phone-squad-folder-needs-archive").textContent(), "2");
      assert.match(await page.getByTestId("phone-squad-folder-archive").textContent(), /Asleep/);

      // Move buttons stay bounded inside each group
      assert.equal(await page.getByTestId("phone-squad-move-up-cw-a").isDisabled(), true);
      assert.equal(await page.getByTestId("phone-squad-move-down-cw-a").isDisabled(), false);
      assert.equal(await page.getByTestId("phone-squad-move-up-cw-b").isDisabled(), false);
      assert.equal(await page.getByTestId("phone-squad-move-down-cw-b").isDisabled(), true);

      // Move glyph centering: ↑/↓ text node center within 2px of button center
      const glyphDeltas = await page.evaluate(() => {
        return [...document.querySelectorAll(".phone-squad-move")].map((btn) => {
          const b = btn.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(btn.firstChild);
          const g = range.getBoundingClientRect();
          return {
            testId: btn.getAttribute("data-testid"),
            dx: Math.abs((g.left + g.right) / 2 - (b.left + b.right) / 2),
            dy: Math.abs((g.top + g.bottom) / 2 - (b.top + b.bottom) / 2),
          };
        });
      });
      assert.ok(glyphDeltas.length > 0, "expected visible Move buttons");
      for (const d of glyphDeltas) {
        assert.ok(d.dx <= 2, `${d.testId}: glyph X offset ${d.dx.toFixed(2)}px > 2px`);
        assert.ok(d.dy <= 2, `${d.testId}: glyph Y offset ${d.dy.toFixed(2)}px > 2px`);
      }

      // Capture 390x844 screenshot when requested (one open folder + one asleep closed folder)
      if (process.env.VS_TEST_SHOT_PATH) {
        await page.screenshot({ path: process.env.VS_TEST_SHOT_PATH, fullPage: false });
      }

      // Needs me first keeps groups intact, closed folder still shows badge 2, sorts within each group
      await page.getByTestId("phone-squad-sort-needs").tap();
      await page.waitForFunction(() => {
        const rows = [...document.querySelectorAll('[data-testid="phone-squad-folder-items-client-work"] .phone-squad-row')];
        return rows[0]?.getAttribute("data-team-id") === "cw-b";
      });
      assert.deepEqual(await groupIds(page, '[data-testid="phone-squad-folder-items-client-work"]'), ["cw-b", "cw-a"]);
      assert.equal(await page.getByTestId("phone-squad-folder-toggle-archive").getAttribute("aria-expanded"), "false");
      assert.equal(await page.getByTestId("phone-squad-folder-needs-archive").textContent(), "2");

      // Tap asleep folder to open it -> ar-b sorts first under Needs me first
      await page.getByTestId("phone-squad-folder-toggle-archive").tap();
      assert.equal(await page.getByTestId("phone-squad-folder-toggle-archive").getAttribute("aria-expanded"), "true");
      assert.deepEqual(await groupIds(page, '[data-testid="phone-squad-folder-items-archive"]'), ["ar-b", "ar-a"]);
      assert.equal(await page.getByTestId("phone-squad-row-ar-b").locator(".phone-badge").textContent(), "2");

      // Recent sorts within each group independently
      await page.getByTestId("phone-squad-sort-recent").tap();
      assert.deepEqual(
        await groupIds(page, '[data-testid="phone-squad-group-active"]'),
        ["proj-act-2", "proj-ghost", "proj-act-1", "proj-main"],
      );
      assert.deepEqual(await groupIds(page, '[data-testid="phone-squad-folder-items-client-work"]'), ["cw-b", "cw-a"]);
      assert.deepEqual(await groupIds(page, '[data-testid="phone-squad-folder-items-archive"]'), ["ar-b", "ar-a"]);

      // Back to My order -> Move up inside Archive swaps only within Archive
      await page.getByTestId("phone-squad-sort-order").tap();
      assert.deepEqual(await groupIds(page, '[data-testid="phone-squad-folder-items-archive"]'), ["ar-a", "ar-b"]);
      assert.equal(await page.getByTestId("phone-squad-move-up-ar-a").isDisabled(), true);
      assert.equal(await page.getByTestId("phone-squad-move-down-ar-b").isDisabled(), true);
      await page.getByTestId("phone-squad-move-up-ar-b").tap();
      await page.waitForFunction(() => {
        const rows = [...document.querySelectorAll('[data-testid="phone-squad-folder-items-archive"] .phone-squad-row')];
        return rows[0]?.getAttribute("data-team-id") === "ar-b";
      });
      assert.equal(state.puts.length, 1);
      assert.deepEqual(await groupIds(page, '[data-testid="phone-squad-folder-items-client-work"]'), ["cw-a", "cw-b"]);
    } finally {
      await ctx.close();
    }

    // 320x640: long project name wraps to 2 lines with badge + two Move buttons, buttons stay centered & aligned
    const narrow = makeFolderFixture(now);
    const longTeam = narrow.teams.find((t) => t.id === "cw-b");
    longTeam.name = "Northstar Mobile Companion App";
    const narrowState = { folders: structuredClone(narrow.folders), teams: structuredClone(narrow.teams), revision: "rev-1", seq: 1, puts: [] };
    const narrowEsStub = `window.EventSource = class { constructor(){this.readyState=1;setTimeout(()=>{this.onopen?.();this.onmessage?.({data:JSON.stringify({kind:"connected"})});this.onmessage?.({data:JSON.stringify({kind:"roster",agents:${JSON.stringify(narrow.agents)}})});},20);} close(){this.readyState=2;} };`;
    const narrowInit = `localStorage.setItem("vs.skin","final-mock");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.team","proj-main");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark","app.vibe":"boring"}));${narrowEsStub}`;
    const ctx320 = await browser.newContext({ viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true, colorScheme: "dark" });
    try {
      await ctx320.addInitScript(narrowInit);
      const page = await ctx320.newPage();
      await mountSharedRoutes(page, narrowState, { agents: narrow.agents, decisions: narrow.decisions, now });
      await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("phone-cockpit").waitFor({ timeout: 15_000 });
      await page.locator("#shell-v2-phone-tab-chat").tap();
      await page.getByTestId("phone-squad-pill").tap();
      await page.getByTestId("phone-squad-menu").waitFor({ timeout: 10_000 });
      await page.getByTestId("phone-squad-folder-needs-client-work").waitFor({ timeout: 10_000 });

      const metrics = await page.evaluate(() => {
        const list = document.querySelector('[data-testid="phone-squad-list"]');
        const row = document.querySelector('[data-testid="phone-squad-row-cw-b"]');
        const nameEl = row.querySelector(".phone-squad-opt-name");
        const range = document.createRange();
        range.selectNodeContents(nameEl);
        const lineTops = new Set([...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1).map((r) => Math.round(r.top / 4)));
        const rowRect = row.getBoundingClientRect();
        const moveMetrics = [...row.querySelectorAll(".phone-squad-move")].map((btn) => {
          const b = btn.getBoundingClientRect();
          const gr = document.createRange();
          gr.selectNodeContents(btn.firstChild);
          const g = gr.getBoundingClientRect();
          return {
            w: b.width,
            h: b.height,
            rowAlignDy: Math.abs((b.top + b.bottom) / 2 - (rowRect.top + rowRect.bottom) / 2),
            dx: Math.abs((g.left + g.right) / 2 - (b.left + b.right) / 2),
            dy: Math.abs((g.top + g.bottom) / 2 - (b.top + b.bottom) / 2),
          };
        });
        const badge = row.querySelector(".phone-badge").getBoundingClientRect();
        return {
          lines: lineTops.size,
          lineClamp: getComputedStyle(nameEl).webkitLineClamp,
          rowH: rowRect.height,
          badgeW: badge.width,
          overflowX: list.scrollWidth - list.clientWidth,
          moveMetrics,
        };
      });
      assert.equal(metrics.lineClamp, "2", `expected line-clamp 2, got ${metrics.lineClamp}`);
      assert.equal(metrics.lines, 2, `expected long name to wrap onto 2 lines at 320px, got ${metrics.lines}`);
      assert.ok(metrics.rowH >= 43.5, `row height ${metrics.rowH}px < 44px`);
      assert.ok(metrics.badgeW >= 18, `badge squeezed to ${metrics.badgeW}px`);
      assert.ok(metrics.overflowX <= 1, `horizontal overflow ${metrics.overflowX}px at 320px`);
      for (const m of metrics.moveMetrics) {
        assert.ok(m.w >= 43.5 && m.h >= 43.5, `Move button ${m.w}x${m.h} < 44x44`);
        assert.ok(m.rowAlignDy <= 2, `Move button row vertical alignment offset ${m.rowAlignDy.toFixed(2)}px > 2px`);
        assert.ok(m.dx <= 2 && m.dy <= 2, `Move glyph offset (${m.dx.toFixed(2)}, ${m.dy.toFixed(2)}) > 2px`);
      }

      if (process.env.VS_TEST_SHOT_320_PATH) {
        await page.getByTestId("phone-squad-row-cw-b").scrollIntoViewIfNeeded();
        await page.screenshot({ path: process.env.VS_TEST_SHOT_320_PATH, fullPage: false });
      }
    } finally {
      await ctx320.close();
    }
  });
});

test("phoneSleepTargetFolder prefers permanent Sleep folder over other asleep folders", () => {
  assert.equal(
    phoneSleepTargetFolder([
      { name: "Client Work", asleep: false },
      { name: "Archive", asleep: true },
      { name: "Sleep", asleep: true },
    ]),
    "Sleep",
  );
  assert.equal(
    phoneSleepTargetFolder([
      { name: "Client Work", asleep: false },
      { name: "Archive", asleep: true },
    ]),
    "Archive",
  );
  assert.equal(phoneSleepTargetFolder([{ name: "Client Work", asleep: false }]), null);
});

test("phone project menu: move into folder, back to top level, sleep (closed by default), wake, Back closes picker then menu, PC sees saved change", { skip, timeout: 120_000 }, async () => {
  const sessionOpts = {
    chromium: pw.chromium,
    exe,
    ...(CUSTOM_DIST ? { ensure: async () => {}, serve: () => serveDir(CUSTOM_DIST) } : {}),
  };
  const groupIds = (page, sel) =>
    page.locator(`${sel} .phone-squad-row`).evaluateAll((els) => els.map((e) => e.getAttribute("data-team-id")));

  await withBrowserSession(sessionOpts, async ({ browser, baseUrl }) => {
    const now = Date.now();
    const { folders, teams, agents, decisions } = makeFolderFixture(now);
    const state = { folders: structuredClone(folders), teams: structuredClone(teams), revision: "rev-1", seq: 1, puts: [], patches: [] };
    const esStub = `window.EventSource = class { constructor(){this.readyState=1;setTimeout(()=>{this.onopen?.();this.onmessage?.({data:JSON.stringify({kind:"connected"})});this.onmessage?.({data:JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})});},20);} close(){this.readyState=2;} };`;
    const initStorage = `localStorage.setItem("vs.skin","final-mock");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.team","proj-main");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark","app.vibe":"boring"}));${esStub}`;

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" });
    try {
      await ctx.addInitScript(initStorage);
      const page = await ctx.newPage();
      await mountSharedRoutes(page, state, { agents, decisions, now });
      await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("phone-cockpit").waitFor({ timeout: 15_000 });
      await page.locator("#shell-v2-phone-tab-chat").tap();
      await page.getByTestId("phone-squad-pill").tap();
      await page.getByTestId("phone-squad-menu").waitFor({ timeout: 10_000 });
      await page.getByTestId("phone-squad-move-folder-proj-act-1").waitFor({ timeout: 10_000 });

      // Open Move-to-folder picker for Atlas (proj-act-1)
      await page.getByTestId("phone-squad-move-folder-proj-act-1").tap();
      await page.getByTestId("phone-squad-move-picker").waitFor({ timeout: 5_000 });

      // Geometry: picker stays inside menu above bottom tab bar; all option touch targets >= 44px
      const pickerGeom = await page.evaluate(() => {
        const menu = document.querySelector('[data-testid="phone-squad-menu"]').getBoundingClientRect();
        const tabs = document.querySelector(".shell-v2-phone-tabs").getBoundingClientRect();
        const list = document.querySelector('[data-testid="phone-squad-move-options"]');
        const btns = [...document.querySelectorAll(".phone-squad-picker-opt, .phone-squad-picker-back")].map((b) => b.getBoundingClientRect());
        return {
          menuBottom: menu.bottom,
          tabsTop: tabs.top,
          minBtnH: Math.min(...btns.map((r) => r.height)),
          overscroll: getComputedStyle(list).overscrollBehaviorY || getComputedStyle(list).overscrollBehavior,
        };
      });
      assert.ok(pickerGeom.menuBottom <= pickerGeom.tabsTop + 0.5, `picker bottom (${pickerGeom.menuBottom}) must not cover tabs (${pickerGeom.tabsTop})`);
      assert.ok(pickerGeom.minBtnH >= 43.5, `picker buttons must be >=44px tall (got ${pickerGeom.minBtnH})`);
      assert.match(pickerGeom.overscroll, /contain/, "picker list overscroll must be contained");

      // Optional 390x844 screenshot of the open Move-to-folder picker
      if (process.env.VS_TEST_MOVE_SHOT_PATH) {
        await page.screenshot({ path: process.env.VS_TEST_MOVE_SHOT_PATH, fullPage: false });
      }

      // First Back closes the picker and keeps the menu open; second Back closes the menu
      await page.goBack();
      await page.getByTestId("phone-squad-move-picker").waitFor({ state: "detached", timeout: 5_000 });
      assert.equal(await page.getByTestId("phone-squad-menu").count(), 1, "first Back must leave project menu open");
      await page.goBack();
      await page.getByTestId("phone-squad-menu").waitFor({ state: "detached", timeout: 5_000 });

      // Re-open menu -> Move Atlas into Client Work via PATCH /api/teams (setTeamFolder)
      await page.getByTestId("phone-squad-pill").tap();
      await page.getByTestId("phone-squad-move-folder-proj-act-1").tap();
      await page.getByTestId("phone-squad-move-picker").waitFor({ timeout: 5_000 });
      await page.getByTestId("phone-squad-move-dest-client-work").tap();
      await page.getByTestId("phone-squad-move-picker").waitFor({ state: "detached", timeout: 5_000 });
      await page.waitForFunction(() => {
        const items = document.querySelector('[data-testid="phone-squad-folder-items-client-work"]');
        return Boolean(items?.querySelector('[data-team-id="proj-act-1"]'));
      });
      assert.deepEqual(await groupIds(page, '[data-testid="phone-squad-folder-items-client-work"]'), ["proj-act-1", "cw-a", "cw-b"]);
      assert.equal(state.patches.length, 1);
      assert.equal(state.patches[0].op, "setTeamFolder");
      assert.equal(state.patches[0].teamId, "proj-act-1");
      assert.equal(state.patches[0].folder, "Client Work");
      assert.equal(state.teams.find((t) => t.id === "proj-act-1")?.folder, "Client Work");

      // Desktop reading the same /api/teams sees Atlas inside Client Work
      const dCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
      try {
        await dCtx.addInitScript(`localStorage.setItem("vs.skin","final-mock");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.team","proj-main");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark","app.vibe":"boring"}));${esStub}`);
        const dPage = await dCtx.newPage();
        await mountSharedRoutes(dPage, state, { agents, decisions, now });
        await dPage.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
        await dPage.locator("[data-rail-project='proj-act-1']").waitFor({ timeout: 15_000 });
        const inClientWork = await dPage.evaluate(() => {
          const btn = document.querySelector("[data-rail-project='proj-act-1']");
          return btn?.closest(".shell-v2-rail-folder")?.textContent ?? "";
        });
        assert.match(inClientWork, /Client Work/, "PC rail must show Atlas inside Client Work folder");
      } finally {
        await dCtx.close();
      }

      // Move Atlas back to Top level
      await page.getByTestId("phone-squad-move-folder-proj-act-1").tap();
      await page.getByTestId("phone-squad-move-picker").waitFor({ timeout: 5_000 });
      assert.equal(await page.getByTestId("phone-squad-move-dest-client-work").getAttribute("aria-selected"), "true");
      await page.getByTestId("phone-squad-move-dest-top-level").tap();
      await page.getByTestId("phone-squad-move-picker").waitFor({ state: "detached", timeout: 5_000 });
      await page.waitForFunction(() => {
        const active = document.querySelector('[data-testid="phone-squad-group-active"]');
        return Boolean(active?.querySelector('[data-team-id="proj-act-1"]'));
      });
      assert.equal(state.patches.length, 2);
      assert.equal(state.patches[1].op, "setTeamFolder");
      assert.equal(state.patches[1].folder, null);
      assert.equal(state.teams.find((t) => t.id === "proj-act-1")?.folder, undefined);

      // Sleep Atlas -> moves into Sleep folder (NOT Archive), which is closed by default
      assert.equal(await page.getByTestId("phone-squad-folder-sleep").count(), 0, "empty Sleep folder starts hidden");
      await page.getByTestId("phone-squad-sleep-toggle-proj-act-1").tap();
      await page.getByTestId("phone-squad-folder-sleep").waitFor({ timeout: 5_000 });
      assert.equal(state.patches.length, 3);
      assert.equal(state.patches[2].op, "setTeamFolder");
      assert.equal(state.patches[2].folder, "Sleep");
      assert.equal(state.teams.find((t) => t.id === "proj-act-1")?.folder, "Sleep");
      assert.equal(await page.getByTestId("phone-squad-folder-sleep").getAttribute("data-asleep"), "true");
      assert.equal(await page.getByTestId("phone-squad-folder-toggle-sleep").getAttribute("aria-expanded"), "false", "Sleep folder must be closed by default");
      assert.equal(await page.getByTestId("phone-squad-folder-items-sleep").count(), 0);
      assert.equal(await page.getByTestId("phone-squad-folder-count-sleep").textContent(), "1");
      assert.match(await page.getByTestId("phone-squad-folder-toggle-sleep").textContent(), /Sleep.*1.*Asleep/);
      assert.equal(await page.getByTestId("phone-squad-folder-status").textContent(), "Atlas moved to Sleep");

      // Open Sleep folder -> Wake Atlas -> returns to active top-level list, empty Sleep hides again
      await page.getByTestId("phone-squad-folder-toggle-sleep").tap();
      assert.equal(await page.getByTestId("phone-squad-folder-toggle-sleep").getAttribute("aria-expanded"), "true");
      assert.deepEqual(await groupIds(page, '[data-testid="phone-squad-folder-items-sleep"]'), ["proj-act-1"]);
      assert.equal(await page.getByTestId("phone-squad-sleep-toggle-proj-act-1").getAttribute("data-action"), "wake");
      await page.getByTestId("phone-squad-sleep-toggle-proj-act-1").tap();
      await page.waitForFunction(() => {
        const active = document.querySelector('[data-testid="phone-squad-group-active"]');
        return Boolean(active?.querySelector('[data-team-id="proj-act-1"]'));
      });
      assert.equal(state.patches.length, 4);
      assert.equal(state.patches[3].op, "setTeamFolder");
      assert.equal(state.patches[3].folder, null);
      assert.equal(state.teams.find((t) => t.id === "proj-act-1")?.folder, undefined);
      assert.equal(await page.getByTestId("phone-squad-folder-sleep").count(), 0, "empty Sleep folder hides again after Wake");
      assert.equal(await page.getByTestId("phone-squad-folder-status").count(), 0, "sleep status clears after Wake");
      assert.equal(await page.getByTestId("phone-squad-sleep-toggle-proj-act-1").getAttribute("data-action"), "sleep");
    } finally {
      await ctx.close();
    }

    // 320x640: long project and folder names wrap to 2 lines in Move-to-folder picker; Sleep shows pinned status banner
    const wrapFix = makeFolderFixture(now);
    wrapFix.teams.find((t) => t.id === "proj-act-1").name = "Atlas Platform Migration Initiative";
    const LONG_FOLDER = "A very long folder name for client deliverables";
    wrapFix.folders.push({ name: LONG_FOLDER, asleep: false });
    const wrapState = { folders: structuredClone(wrapFix.folders), teams: structuredClone(wrapFix.teams), revision: "rev-1", seq: 1, puts: [], patches: [] };
    const wrapEsStub = `window.EventSource = class { constructor(){this.readyState=1;setTimeout(()=>{this.onopen?.();this.onmessage?.({data:JSON.stringify({kind:"connected"})});this.onmessage?.({data:JSON.stringify({kind:"roster",agents:${JSON.stringify(wrapFix.agents)}})});},20);} close(){this.readyState=2;} };`;
    const wrapInit = `localStorage.setItem("vs.skin","final-mock");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.team","proj-main");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark","app.vibe":"boring"}));${wrapEsStub}`;
    const ctxWrap = await browser.newContext({ viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true, colorScheme: "dark" });
    try {
      await ctxWrap.addInitScript(wrapInit);
      const page = await ctxWrap.newPage();
      await mountSharedRoutes(page, wrapState, { agents: wrapFix.agents, decisions: wrapFix.decisions, now });
      await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("phone-cockpit").waitFor({ timeout: 15_000 });
      await page.locator("#shell-v2-phone-tab-chat").tap();
      await page.getByTestId("phone-squad-pill").tap();
      await page.getByTestId("phone-squad-menu").waitFor({ timeout: 10_000 });
      // Action buttons at 320px: "Move…" fits without truncation; disabled text colour dims below enabled (no opacity).
      const actionBtnCheck = await page.evaluate(() => {
        const moveBtn = document.querySelector('[data-testid="phone-squad-move-folder-proj-act-1"]');
        const sleepBtn = document.querySelector('[data-testid="phone-squad-sleep-toggle-proj-act-1"]');
        const measure = (btn) => {
          const cs = getComputedStyle(btn);
          return {
            color: cs.color,
            opacity: cs.opacity,
            fontWeight: cs.fontWeight,
            overflowX: btn.scrollWidth - btn.clientWidth,
          };
        };
        const enabled = { move: measure(moveBtn), sleep: measure(sleepBtn) };
        moveBtn.setAttribute("disabled", "");
        sleepBtn.setAttribute("disabled", "");
        const disabled = { move: measure(moveBtn), sleep: measure(sleepBtn) };
        moveBtn.removeAttribute("disabled");
        sleepBtn.removeAttribute("disabled");
        return {
          moveText: moveBtn.textContent?.trim(),
          moveTitle: moveBtn.getAttribute("title"),
          moveAria: moveBtn.getAttribute("aria-label"),
          enabled,
          disabled,
        };
      });
      assert.equal(actionBtnCheck.moveText, "Move…");
      assert.equal(actionBtnCheck.moveTitle, "Move to folder…");
      assert.match(actionBtnCheck.moveAria ?? "", /Move .* to folder…/);
      assert.ok(actionBtnCheck.enabled.move.overflowX <= 0, `Move… button truncated at 320px (overflow ${actionBtnCheck.enabled.move.overflowX}px)`);
      assert.notEqual(actionBtnCheck.disabled.move.color, actionBtnCheck.enabled.move.color, "disabled Move… colour must differ from enabled");
      assert.notEqual(actionBtnCheck.disabled.sleep.color, actionBtnCheck.enabled.sleep.color, "disabled Sleep colour must differ from enabled");
      assert.equal(actionBtnCheck.disabled.move.opacity, "1", "disabled Move… must dim by colour, not opacity");
      assert.equal(actionBtnCheck.disabled.sleep.opacity, "1", "disabled Sleep must dim by colour, not opacity");
      await page.getByTestId("phone-squad-move-folder-proj-act-1").tap();
      await page.getByTestId("phone-squad-move-picker").waitFor({ timeout: 5_000 });

      const wrapMetrics = await page.evaluate((folderName) => {
        const picker = document.querySelector('[data-testid="phone-squad-move-picker"]');
        const list = document.querySelector('[data-testid="phone-squad-move-options"]');
        const titleEl = picker.querySelector(".phone-squad-picker-project");
        const optBtn = [...list.querySelectorAll(".phone-squad-picker-opt")].find((b) => b.getAttribute("data-folder-name") === folderName);
        const optName = optBtn.querySelector(".phone-squad-picker-opt-name");
        const countLines = (el) => {
          const r = document.createRange();
          r.selectNodeContents(el);
          return new Set([...r.getClientRects()].filter((x) => x.width > 1 && x.height > 1).map((x) => Math.round(x.top / 4))).size;
        };
        return {
          titleLines: countLines(titleEl),
          titleClamp: getComputedStyle(titleEl).webkitLineClamp,
          titleWhiteSpace: getComputedStyle(titleEl).whiteSpace,
          optLines: countLines(optName),
          optClamp: getComputedStyle(optName).webkitLineClamp,
          optWhiteSpace: getComputedStyle(optName).whiteSpace,
          optH: optBtn.getBoundingClientRect().height,
          overflowX: list.scrollWidth - list.clientWidth,
        };
      }, LONG_FOLDER);
      assert.equal(wrapMetrics.titleClamp, "2", `picker title line-clamp must be 2, got ${wrapMetrics.titleClamp}`);
      assert.equal(wrapMetrics.titleLines, 2, `picker title must wrap to 2 lines at 320px, got ${wrapMetrics.titleLines}`);
      assert.notEqual(wrapMetrics.titleWhiteSpace, "nowrap");
      assert.equal(wrapMetrics.optClamp, "2", `picker folder name line-clamp must be 2, got ${wrapMetrics.optClamp}`);
      assert.equal(wrapMetrics.optLines, 2, `picker folder name must wrap to 2 lines at 320px, got ${wrapMetrics.optLines}`);
      assert.notEqual(wrapMetrics.optWhiteSpace, "nowrap");
      assert.ok(wrapMetrics.optH >= 43.5, `picker option height ${wrapMetrics.optH} < 44px`);
      assert.ok(wrapMetrics.overflowX <= 1, `picker horizontal overflow ${wrapMetrics.overflowX}px at 320px`);

      if (process.env.VS_TEST_PICKER_320_PATH) {
        await page.screenshot({ path: process.env.VS_TEST_PICKER_320_PATH, fullPage: false });
      }

      // Close picker -> Sleep Beacon -> pinned status banner visible at 320 without scrolling to bottom
      await page.getByTestId("phone-squad-move-cancel").tap();
      await page.getByTestId("phone-squad-move-picker").waitFor({ state: "detached", timeout: 5_000 });
      await page.getByTestId("phone-squad-sleep-toggle-proj-act-2").tap();
      await page.getByTestId("phone-squad-folder-status").waitFor({ timeout: 5_000 });
      assert.equal(await page.getByTestId("phone-squad-folder-status").textContent(), "Beacon moved to Sleep");
      const statusBox = await page.evaluate(() => {
        const menu = document.querySelector('[data-testid="phone-squad-menu"]').getBoundingClientRect();
        const st = document.querySelector('[data-testid="phone-squad-folder-status"]').getBoundingClientRect();
        const tabs = document.querySelector(".shell-v2-phone-tabs").getBoundingClientRect();
        return { top: st.top, bottom: st.bottom, menuTop: menu.top, menuBottom: menu.bottom, tabsTop: tabs.top };
      });
      assert.ok(statusBox.top >= statusBox.menuTop && statusBox.bottom <= statusBox.menuBottom, "sleep status must be visible inside menu without scrolling");
      assert.ok(statusBox.menuBottom <= statusBox.tabsTop + 0.5, "menu with sleep status must not cover bottom tabs");
      if (process.env.VS_TEST_SLEEP_320_PATH) {
        await page.screenshot({ path: process.env.VS_TEST_SLEEP_320_PATH, fullPage: false });
      }
    } finally {
      await ctxWrap.close();
    }
  });
});
