import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession, REPO_ROOT } from "../scripts/ui-overlap/env.mjs";
import { formatEasternTime, PROMISE_SORT_KEY, PROMISE_VIEW_KEY, PROMISE_VIEW_KEY_V2 } from "../src/timelinePromiseLogic.ts";

async function openOtherAndSelect(page, mode, action = "click") {
  await page.getByTestId("pv-other-views-btn")[action]();
  await page.getByTestId("pv-other-views-menu").waitFor({ state: "visible", timeout: 5_000 });
  await page.getByTestId(`pv-switch-${mode}`)[action]();
}

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const DIST_FONTS_DIR = path.join(REPO_ROOT, "dist", "fonts");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

async function serveDistWithWebp() {
  const distDir = path.join(REPO_ROOT, "dist");
  const server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    let filePath = path.join(distDir, pathname === "/" ? "index.html" : pathname);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) filePath = path.join(distDir, "index.html");
    res.setHeader("content-type", MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream");
    fs.createReadStream(filePath).on("error", () => { res.statusCode = 404; res.end("Not found"); }).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

function loadRealUiPromisePayload() {
  const raw = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "docs", "promises", "vibesquad-ui.json"), "utf8"),
  );
  return {
    promises: [
      {
        ...raw,
        updatedAt: "2026-12-24T20:00:00Z",
        parts: raw.parts.map((p) => ({
          ...p,
          ready: p.pieces.length > 0 && p.pieces.every((pc) => pc.done),
          working: p.id === "timeline" ? [{ agentId: "hub-ui", title: "Hub UI builder" }] : [],
        })),
      },
    ],
  };
}

export function makeDemoPromisesPayload() {
  const img = (id) => `/ui/promise/${id}.webp`;
  const part = (id, title, groupId, pieces, ready, working = []) => ({
    id,
    title,
    groupId,
    image: img(id),
    pieces: pieces.map(([text, done], i) => ({ id: `${id}-p${i + 1}`, text, done })),
    ready,
    working,
  });

  return {
    promises: [
      {
        id: "ui-complete",
        title: "VibeSquad's UI is complete",
        detail: "Every screen is made and you can open it, click around and test it. It doesn't have to be hooked up yet.",
        order: 1,
        updatedAt: "2026-12-24T20:00:00Z",
        groups: [
          { id: "around", title: "Around every page" },
          { id: "running", title: "Running the work" },
          { id: "making", title: "Making things" },
          { id: "testing", title: "Testing and shipping" },
        ],
        parts: [
          part("top-bar-and-rail", "Top bar and rail", "around", [["Top bar chrome", true], ["Project rail", true], ["Status chips", true]], true),
          part("one-chat", "One chat", "around", [["Message thread", true], ["Draft composer", true]], true),
          part("home", "Home", "running", [["Squad overview", true], ["Active cards", true], ["Quick actions", true]], true),
          part("decide", "Decide", "running", [["Open asks queue", true], ["Option cards", true], ["Answer submit", true]], true),
          part("timeline", "Timeline", "running", [["Rows open to their pieces", true], ["Workers show where work is happening", true], ["Showing a promise and all its parts", false]], false, [{ agentId: "hub-ui", title: "Hub UI builder" }]),
          part("feature-page", "Feature page", "running", [["Status header", true], ["Action bar", true], ["The picture of the plan", false]], false),
          part("conference", "Conference", "making", [["Multi-seat relay", true], ["Slate output", true], ["Topic controls", true]], true),
          part("wireframe", "Wireframe", "making", [["Canvas draw", true], ["Render preview", true], ["Accept or undo after a screen is built", false]], false),
          part("blueprint", "Blueprint", "making", [["Screen graph", true], ["Edges", true], ["Opening a screen from the map", false]], false),
          part("darkroom", "Darkroom", "making", [["Image loupe", true], ["Markup pins", true], ["Compare split", true]], true),
          part("gallery", "Gallery", "making", [["Mascot cast", true], ["Palette swatches", true], ["Picking which look a role uses", false]], false),
          part("storybook", "Storybook", "making", [["Story arc", true], ["Scenes list", true], ["Glossary", true]], true),
          part("try", "Try", "testing", [["Preview iframe", true], ["Device presets", true], ["Live tuning, and games that run in their own window", false]], false),
          part("usage", "Usage", "testing", [["Provider limits", true], ["Spend chart", true], ["Alert banner", true]], true),
          part("release", "Release", "testing", [["Channel status", true], ["Release notes", true], ["Recent logs", true]], true),
        ],
      },
      {
        id: "one-chat-solid",
        title: "One chat holds everything, and nothing gets lost",
        detail: "Every reply, link and draft stays put across restarts.",
        order: 2,
        updatedAt: "2026-12-24T19:00:00Z",
        groups: [{ id: "chat", title: "Chat guarantees" }],
        parts: Array.from({ length: 9 }, (_, i) =>
          part(`chat-${i + 1}`, `Guarantee ${i + 1}`, "chat", [["Verified", i < 7]], i < 7),
        ),
      },
      {
        id: "reviews-fast",
        title: "Reviews never hold work up",
        detail: "Safe slices move forward while reviews run alongside.",
        order: 3,
        updatedAt: "2026-12-24T18:00:00Z",
        groups: [{ id: "rev", title: "Review flow" }],
        parts: Array.from({ length: 6 }, (_, i) =>
          part(`rev-${i + 1}`, `Check ${i + 1}`, "rev", [["Wired", i < 5]], i < 5),
        ),
      },
      {
        id: "work-keeps-going",
        title: "Work keeps going until the promise is done",
        detail: "No silent stalls between handoffs.",
        order: 4,
        updatedAt: "2026-12-24T17:00:00Z",
        groups: [{ id: "auto", title: "Continuity" }],
        parts: [part("auto-1", "Resume loop", "auto", [["Auto-resume after restart", false]], false)],
      },
      {
        id: "model-pick",
        title: "A model pick never falls back to the wrong model",
        detail: "Failover respects the tier and reports clearly.",
        order: 5,
        updatedAt: "2026-12-24T16:00:00Z",
        groups: [{ id: "models", title: "Model routing" }],
        parts: Array.from({ length: 3 }, (_, i) =>
          part(`mod-${i + 1}`, `Guard ${i + 1}`, "models", [["Checked", false]], false),
        ),
      },
    ],
  };
}

const DEMO_TEAMS = [
  {
    id: "vibesquad",
    name: "VibeSquad",
    color: "#b07cf5",
    lanes: [
      { id: "hub", name: "Hub", hub: true },
      { id: "ui", name: "UI" },
    ],
  },
  {
    id: "playlab",
    name: "PlayLab",
    color: "#61e8b3",
    lanes: [{ id: "hub", name: "Hub", hub: true }],
  },
];

const DEMO_AGENTS = [
  {
    id: "rn-overlord",
    provider: "gemini",
    title: "Overlord",
    status: "idle",
    cwd: "/workspace/project",
    labels: { team: "vibesquad", lane: "hub", role: "lead" },
  },
  {
    id: "pl-overlord",
    provider: "gemini",
    title: "Overlord",
    status: "idle",
    cwd: "/workspace/playlab",
    labels: { team: "playlab", lane: "hub", role: "lead" },
  },
];

function makeRoutes(promisesHandler) {
  return [
    ["**/fonts/*.woff2", (r) => {
      const fname = path.basename(new URL(r.request().url()).pathname);
      const fpath = path.join(DIST_FONTS_DIR, fname);
      if (fs.existsSync(fpath)) {
        return r.fulfill({ status: 200, contentType: "font/woff2", body: fs.readFileSync(fpath) });
      }
      return r.continue();
    }],
    ["**/api/teams", (r) => r.fulfill({ json: { teams: DEMO_TEAMS, folders: [] } })],
    [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
    ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
    ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
    ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
    [/\/__vibesquad\/scheduler\/status(?:\?|$)/, (r) => r.fulfill({
      json: {
        ok: true,
        projects: { vibesquad: { waveNumber: 4 } },
        work: [],
        laneNext: {},
        promises: [],
        history: { units: [] },
      },
    })],
    [/\/__vibesquad\/bugs\/hits(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
    [/\/__vibesquad\/leave(?:\?|$)/, (r) => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
    [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
    ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
    [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, items: [], proposals: [] } })],
    ["**/__vibesquad/proposals/find?*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
    [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: [], hasOlder: false } })],
    [/\/__vibesquad\/timeline-promises(?:\?|$)/, promisesHandler],
  ];
}

function makeInitScript(extra = "") {
  return `
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.theme", "dark");
    ${extra}
    window.EventSource = class {
      constructor() {
        setTimeout(() => {
          this.onopen && this.onopen();
          this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
          this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(DEMO_AGENTS)} }) });
        }, 0);
      }
      close() {}
    };
  `;
}

test("Timeline promise views switch, select, keep map stationary, remember choice, and handle empty/error", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDistWithWebp }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`;

    // 1. Populated promises: Floor default (ignoring legacy v1), switch via Other views to Map, drawer doesn't move map, Donut switching, Other promises, remember choice
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
        initScript: makeInitScript(`if (!sessionStorage.getItem("__pv_init")) { sessionStorage.setItem("__pv_init", "1"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "map"); localStorage.removeItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}); }`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: makeDemoPromisesPayload() })),
        url,
      });

      await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(await page.getByTestId("pv-switch-floor").getAttribute("aria-pressed"), "true");
      await openOtherAndSelect(page, "map");
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(await page.evaluate((k) => localStorage.getItem(k), PROMISE_VIEW_KEY_V2), "map");
      assert.match(await page.getByTestId("pv-promise-count").innerText(), /9 of 15/);
      assert.equal(await page.getByTestId("pv-map-worker-timeline").count(), 1);
      assert.equal(await page.getByTestId("pv-map-worker-home").count(), 0);

      // Clicking a map part opens drawer without moving the map, and moves focus into drawer
      const timelineBtn = page.getByTestId("pv-map-part-timeline");
      const beforeBox = await timelineBtn.boundingBox();
      await timelineBtn.click();
      await page.getByTestId("pv-map-drawer").waitFor({ state: "visible" });
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-detail-close");
      const afterBox = await timelineBtn.boundingBox();
      assert.deepEqual(beforeBox, afterBox, "Opening Map detail drawer must not move the map");

      // L1 + U3: Escape closes drawer even when focus is on Ask Overlord in the subbar, without closing station, and returns focus
      await page.getByRole("button", { name: "Ask Overlord" }).focus();
      await page.keyboard.press("Escape");
      await page.getByTestId("pv-map-drawer").waitFor({ state: "hidden" });
      assert.equal(await page.getByTestId("shell-v2-timeline").isVisible(), true, "Escape must not close Timeline station");
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-map-part-timeline");

      // Worker sprite has worker name in title/alt
      assert.match((await page.getByTestId("pv-map-worker-timeline").getAttribute("title")) ?? "", /Hub UI builder/);

      // Switch to Donut; first selection is working part ("timeline")
      await openOtherAndSelect(page, "donut");
      await page.getByTestId("pv-donut-view").waitFor({ state: "visible" });
      assert.match(await page.getByTestId("pv-donut-center").innerText(), /9 of 15/);
      assert.equal(await page.getByTestId("pv-donut-label-timeline").getAttribute("aria-pressed"), "true");
      assert.match(await page.getByTestId("pv-detail").innerText(), /Timeline/);

      // U1: Still open list shows every not-ready part and what is missing without clicking
      const stillOpen = page.getByTestId("pv-donut-still-open");
      await stillOpen.waitFor({ state: "visible" });
      const stillOpenText = await stillOpen.innerText();
      assert.match(stillOpenText, /Still open \(6\)/);
      assert.match(stillOpenText, /Showing a promise and all its parts/);
      assert.match(stillOpenText, /Accept or undo after a screen is built/);
      assert.match(stillOpenText, /Opening a screen from the map/);
      assert.match(stillOpenText, /Picking which look a role uses/);
      assert.match(stillOpenText, /Live tuning/);

      // Clicking another slice/label updates detail
      await page.getByTestId("pv-donut-label-wireframe").click();
      assert.equal(await page.getByTestId("pv-donut-label-wireframe").getAttribute("aria-pressed"), "true");
      assert.match(await page.getByTestId("pv-detail").innerText(), /Wireframe/);

      // On desktop Donut with multiple promises, the promise nav list shows under the ring and bottom Other promises is hidden
      await page.getByTestId("pv-donut-promises").waitFor({ state: "visible" });
      assert.equal(
        await page.evaluate(() => getComputedStyle(document.querySelector(".pv-others")).display),
        "none",
        "Bottom Other promises bar must be hidden while Donut promise list is showing",
      );
      assert.equal(await page.getByTestId("pv-donut-promise-ui-complete").getAttribute("aria-current"), "true");

      // Sorting reorders rows without changing the active promise
      const sortSel = page.getByTestId("pv-donut-sort");
      await sortSel.selectOption("closest");
      assert.equal(await page.getByTestId("pv-donut-promise-ui-complete").getAttribute("aria-current"), "true");
      assert.equal(await page.evaluate((k) => localStorage.getItem(k), PROMISE_SORT_KEY), "closest");

      // Clicking another promise swaps it into view
      await page.getByTestId("pv-donut-promise-one-chat-solid").click();
      assert.match(await page.getByTestId("pv-donut-center").innerText(), /7 of 9/);
      assert.equal(await page.getByTestId("pv-donut-promise-one-chat-solid").getAttribute("aria-current"), "true");

      // Reload remembers Donut and sort choice
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(await page.evaluate((k) => localStorage.getItem(k), PROMISE_VIEW_KEY_V2), "donut");
      assert.equal(await page.getByTestId("pv-donut-sort").inputValue(), "closest");

      // Switch to Timeline via Other views shows existing bar view unchanged and remembers it
      await openOtherAndSelect(page, "timeline");
      await page.getByTestId("feature-gantt").waitFor({ state: "visible" });
      assert.equal(await page.evaluate((k) => localStorage.getItem(k), PROMISE_VIEW_KEY_V2), "timeline");
      await context.close();
    }

    // 2. Empty promises -> bar view when Timeline selected, NO Map/Donut options, and NO flash during slow load
    {
      let release;
      const gate = new Promise((res) => { release = res; });
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes(async (r) => {
          await gate;
          await r.fulfill({ json: { promises: [] } });
        }),
        url,
      });
      // L2 + H1: During initial load, quiet placeholder shows (neither FeatureGantt nor Map view flashes) and Other views stays reachable
      await page.getByTestId("pv-loading-placeholder").waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(await page.getByTestId("feature-gantt").count(), 0);
      assert.equal(await page.getByTestId("pv-map-view").count(), 0);
      assert.equal(await page.getByTestId("pv-switch-floor").isVisible(), true);
      await page.getByTestId("pv-other-views-btn").click();
      await page.getByTestId("pv-other-views-menu").waitFor({ state: "visible", timeout: 5_000 });
      assert.equal(await page.getByTestId("pv-switch-timeline").isVisible(), true);
      await page.keyboard.press("Escape");
      release();
      await page.getByTestId("feature-gantt").waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(250);
      assert.equal(await page.getByTestId("pv-switch-floor").isVisible(), true);
      await page.getByTestId("pv-other-views-btn").click();
      await page.getByTestId("pv-other-views-menu").waitFor({ state: "visible", timeout: 5_000 });
      assert.equal(await page.getByTestId("pv-switch-map").count(), 0);
      assert.equal(await page.getByTestId("pv-switch-donut").count(), 0);
      assert.equal(await page.getByTestId("pv-switch-timeline").isVisible(), true);
      await context.close();
    }

    // 3. Error state (500) -> says could not load, never "0 of 0"
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ status: 500, json: { error: "boom" } })),
        url,
      });
      await page.getByTestId("pv-error").waitFor({ state: "visible", timeout: 20_000 });
      const errText = await page.getByTestId("pv-error").innerText();
      assert.match(errText, /could not load/i);
      assert.doesNotMatch(errText, /0 of 0/);
      await context.close();
    }

    // 4. Malformed 200 -> says could not load (never plain Timeline or "0 of 0")
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) => r.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ promises: [{ id: "bad", title: "Bad", groups: "not-array", parts: [] }] }),
        })),
        url,
      });
      await page.getByTestId("pv-error").waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(await page.getByTestId("feature-gantt").count(), 0);
      assert.match(await page.getByTestId("pv-error").innerText(), /could not load/i);
      await context.close();
    }

    // 5. Zero parts, single part, and 40+ parts Donut scrollable list mode
    {
      const makePartsPromise = (id, title, count) => ({
        promises: [{
          id,
          title,
          detail: "Count test",
          order: 1,
          updatedAt: "2026-12-24T20:00:00Z",
          groups: [{ id: "g1", title: "Group 1" }],
          parts: Array.from({ length: count }, (_, i) => ({
            id: `p-${i + 1}`,
            title: `Part ${i + 1}`,
            groupId: "g1",
            image: null,
            pieces: [{ id: "c1", text: `Open piece ${i + 1}`, done: i % 2 === 0 }],
            ready: i % 2 === 0,
            working: [],
          })),
        }],
      });

      // Zero parts
      {
        const { page, context } = await openPage({
          contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
          initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");`),
          routeHandlers: makeRoutes((r) => r.fulfill({ json: makePartsPromise("zero", "Zero parts", 0) })),
          url,
        });
        await page.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 20_000 });
        assert.match(await page.getByTestId("pv-donut-center").innerText(), /0 of 0/);
        assert.equal(await page.getByTestId("pv-donut-still-open").count(), 0);
        await context.close();
      }

      // Single part
      {
        const { page, context } = await openPage({
          contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
          initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");`),
          routeHandlers: makeRoutes((r) => r.fulfill({ json: makePartsPromise("one", "One part", 1) })),
          url,
        });
        await page.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 20_000 });
        assert.match(await page.getByTestId("pv-donut-center").innerText(), /1 of 1/);
        assert.equal(await page.getByTestId("pv-donut-label-p-1").isVisible(), true);
        await context.close();
      }

      // 42 parts -> scrollable list beside ring, all clickable
      {
        const { page, context } = await openPage({
          contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
          initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");`),
          routeHandlers: makeRoutes((r) => r.fulfill({ json: makePartsPromise("many", "Many parts", 42) })),
          url,
        });
        await page.getByTestId("pv-donut-part-list").waitFor({ state: "visible", timeout: 20_000 });
        assert.equal(await page.getByTestId("pv-donut-view").getAttribute("data-label-layout"), "list");
        const lastBtn = page.getByTestId("pv-donut-label-p-42");
        await lastBtn.scrollIntoViewIfNeeded();
        await lastBtn.click();
        assert.equal(await lastBtn.getAttribute("aria-pressed"), "true");
        assert.match(await page.getByTestId("pv-detail").innerText(), /Part 42/);
        await context.close();
      }
    }

    // 6. Project switch resets active promise and never leaks old project's promises
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) => {
          const team = new URL(r.request().url()).searchParams.get("team");
          if (team === "playlab") {
            return r.fulfill({
              json: {
                promises: [{
                  id: "pl-promise",
                  title: "PlayLab ships",
                  detail: "PlayLab specific promise",
                  order: 1,
                  updatedAt: "2026-12-24T20:00:00Z",
                  groups: [{ id: "g1", title: "Core" }],
                  parts: [{ id: "pl-1", title: "Game loop", groupId: "g1", image: null, pieces: [{ id: "c1", text: "Runs", done: true }], ready: true, working: [] }],
                }],
              },
            });
          }
          return r.fulfill({ json: makeDemoPromisesPayload() });
        }),
        url,
      });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      assert.match(await page.getByTestId("pv-promise-count").innerText(), /9 of 15/);
      await page.goto(`${baseUrl}/?team=playlab&focus=1&agent=station%3Atimeline`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      assert.match(await page.getByTestId("pv-promise-count").innerText(), /1 of 1/);
      assert.match(await page.getByTestId("pv-map-view").innerText(), /PlayLab ships/);
      assert.doesNotMatch(await page.getByTestId("pv-map-view").innerText(), /VibeSquad's UI is complete/);
      await context.close();
    }

    // 7. Phone backdrop closes drawer (U6), wrapped Other promises (U5), donut detail scrollIntoView (U4)
    {
      const phoneInit = makeInitScript(`
        localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");
        Object.defineProperty(window, "innerWidth", { get: () => 1200, configurable: true });
      `);
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 390, height: 844 }, colorScheme: "dark" },
        initScript: phoneInit,
        routeHandlers: makeRoutes((r) => r.fulfill({ json: makeDemoPromisesPayload() })),
        url,
      });
      await page.addStyleTag({ content: ".pv-win { position: fixed !important; inset: 0 !important; z-index: 9999 !important; height: 100vh !important; }" });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByTestId("pv-map-part-timeline").click();
      await page.getByTestId("pv-map-drawer").waitFor({ state: "visible" });
      await page.getByTestId("pv-map-backdrop").waitFor({ state: "visible" });
      // Tap upper area of dimmed backdrop above bottom sheet
      await page.getByTestId("pv-map-backdrop").click({ position: { x: 20, y: 20 } });
      await page.getByTestId("pv-map-drawer").waitFor({ state: "hidden" });

      // U5: Other promises titles wrap instead of single-line ellipsis
      const whiteSpace = await page.evaluate(() => {
        const el = document.querySelector(".pv-other-name");
        return el ? getComputedStyle(el).whiteSpace : null;
      });
      assert.equal(whiteSpace, "normal");
      await context.close();
    }

    // Wide desktop: no page scroll for 15 sample parts at 2560x1440 and 3840x2160
    for (const vp of [{ width: 2560, height: 1440 }, { width: 3840, height: 2160 }]) {
      const { page, context } = await openPage({
        contextOptions: { viewport: vp, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: makeDemoPromisesPayload() })),
        url,
      });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      const mapOverflow = await page.evaluate(() => {
        const el = document.querySelector(".pv-map-scroll");
        return el ? el.scrollHeight - el.clientHeight : 999;
      });
      assert.ok(mapOverflow <= 2, `Map scrolled by ${mapOverflow}px at ${vp.width}x${vp.height}`);
      await openOtherAndSelect(page, "donut");
      await page.getByTestId("pv-donut-view").waitFor({ state: "visible" });
      const donutOverflow = await page.evaluate(() => {
        const el = document.querySelector(".pv-donut-wrap");
        return el ? el.scrollHeight - el.clientHeight : 999;
      });
      assert.ok(donutOverflow <= 2, `Donut scrolled by ${donutOverflow}px at ${vp.width}x${vp.height}`);
      await context.close();
    }

    // 8. H1: Hung first request leaves original Timeline reachable, aborts on FIRST_LOAD_MS timeout, shows error with Retry that recovers
    {
      let calls = 0;
      const aborted = [];
      const timeoutHook = `
        const __origSetTimeout = window.setTimeout.bind(window);
        const __origClearTimeout = window.clearTimeout.bind(window);
        const __origFetch = window.fetch.bind(window);
        window.__firstLoadTimers = new Map();
        window.__promiseAbortSignals = new Set();
        window.fetch = (input, init) => {
          const reqUrl = typeof input === "string" ? input : (input && input.url) || "";
          const signal = (init && init.signal) || (input && input.signal);
          if (reqUrl.includes("/__vibesquad/timeline-promises") && signal) {
            window.__promiseAbortSignals.add(signal);
          }
          return __origFetch(input, init);
        };
        window.setTimeout = (fn, ms, ...args) => {
          const id = __origSetTimeout(fn, ms, ...args);
          if (ms === 20000) {
            window.__firstLoadTimers.set(id, { id, fn: () => fn(...args) });
          }
          return id;
        };
        window.clearTimeout = (id) => {
          window.__firstLoadTimers.delete(id);
          return __origClearTimeout(id);
        };
      `;
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");\n${timeoutHook}`),
        routeHandlers: makeRoutes(async (r) => {
          calls += 1;
          if (calls === 1) {
            // Hang the first request until the client aborts it on timeout.
            await new Promise(() => {});
            return;
          }
          await r.fulfill({ json: makeDemoPromisesPayload() });
        }),
        url,
      });
      page.on("requestfailed", (req) => {
        if (req.url().includes("/__vibesquad/timeline-promises")) {
          aborted.push(req.failure()?.errorText ?? "failed");
        }
      });

      await page.getByTestId("pv-loading-placeholder").waitFor({ state: "visible", timeout: 20_000 });
      // Timeline is reachable immediately via Other views even while the first promises GET is hung
      await openOtherAndSelect(page, "timeline");
      await page.getByTestId("feature-gantt").waitFor({ state: "visible", timeout: 20_000 });

      // Trigger the active FIRST_LOAD_MS abort timer registered by useTimelinePromises.
      // Ignore cleared timers and unrelated 20_000ms UI clock timers (e.g. ShellV2Timeline's cold-deadline
      // setNow timer, whose delay Math.max(0, start + FIRST_LOAD_MS - Date.now()) + 50 equals 20000 at 50ms elapsed).
      const firedCount = await page.evaluate(() => {
        const list = Array.from(window.__firstLoadTimers?.values() ?? []);
        const signals = window.__promiseAbortSignals ?? new Set();
        const origAbort = AbortController.prototype.abort;
        let abortTimerCount = 0;
        for (const t of list) {
          let abortedPromiseSignal = false;
          AbortController.prototype.abort = function (...abortArgs) {
            if (signals.has(this.signal)) abortedPromiseSignal = true;
            return origAbort.apply(this, abortArgs);
          };
          try {
            window.clearTimeout(t.id);
            t.fn();
          } finally {
            AbortController.prototype.abort = origAbort;
          }
          if (abortedPromiseSignal) abortTimerCount += 1;
        }
        return abortTimerCount;
      });
      assert.equal(firedCount, 1, "Expected exactly one FIRST_LOAD_MS timeout timer for timeline-promises");

      await page.getByTestId("pv-other-views-btn").click();
      await page.getByTestId("pv-other-views-menu").waitFor({ state: "visible", timeout: 5_000 });
      await page.getByTestId("pv-switch-map").waitFor({ state: "visible", timeout: 20_000 });
      assert.ok(aborted.length >= 1, `Expected hung request to abort, got ${JSON.stringify(aborted)}`);

      await page.getByTestId("pv-switch-map").click();
      await page.getByTestId("pv-error").waitFor({ state: "visible", timeout: 20_000 });
      assert.match(await page.getByTestId("pv-error").innerText(), /could not load|timed out/i);

      await page.getByRole("button", { name: "Retry" }).click();
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      assert.match(await page.getByTestId("pv-promise-count").innerText(), /9 of 15/);
      assert.equal(calls, 2);
      await context.close();
    }

    // 9. M1: Poll failure after a good load keeps Map/Donut visible with a notice and Retry that clears it
    {
      let calls = 0;
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) => {
          calls += 1;
          if (calls === 2) {
            return r.fulfill({ status: 500, json: { error: "poll failed" } });
          }
          return r.fulfill({ json: makeDemoPromisesPayload() });
        }),
        url,
      });

      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      assert.match(await page.getByTestId("pv-promise-count").innerText(), /9 of 15/);

      await page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));
      await page.getByTestId("pv-refresh-error").waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(await page.getByTestId("pv-error").count(), 0, "Full error box must not replace loaded Map");
      assert.equal(await page.getByTestId("pv-map-view").isVisible(), true);
      assert.match(await page.getByTestId("pv-refresh-error").innerText(), /could not load/i);

      await page.getByTestId("pv-refresh-error").getByRole("button", { name: "Retry" }).click();
      await page.getByTestId("pv-refresh-error").waitFor({ state: "hidden", timeout: 20_000 });
      assert.equal(await page.getByTestId("pv-map-view").isVisible(), true);
      assert.equal(await page.getByTestId("pv-loading-placeholder").count(), 0);
      assert.equal(calls, 3);
      await context.close();
    }

    // 10. H1: In-app project change aborts the previous project's in-flight request
    {
      const abortedTeams = [];
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes(async (r) => {
          const team = new URL(r.request().url()).searchParams.get("team");
          if (team === "vibesquad") {
            await new Promise(() => {});
            return;
          }
          await r.fulfill({
            json: {
              promises: [{
                id: "pl-promise",
                title: "PlayLab ships",
                detail: "PlayLab specific promise",
                order: 1,
                updatedAt: "2026-12-24T20:00:00Z",
                groups: [{ id: "g1", title: "Core" }],
                parts: [{ id: "pl-1", title: "Game loop", groupId: "g1", image: null, pieces: [{ id: "c1", text: "Runs", done: true }], ready: true, working: [] }],
              }],
            },
          });
        }),
        url,
      });
      page.on("requestfailed", (req) => {
        if (req.url().includes("/__vibesquad/timeline-promises")) {
          abortedTeams.push(new URL(req.url()).searchParams.get("team"));
        }
      });

      await page.getByTestId("pv-loading-placeholder").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByTestId("shell-v2-project-switcher").click();
      await page.locator("#shell-v2-mock-project-list button", { hasText: "PlayLab" }).click();
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      assert.match(await page.getByTestId("pv-map-view").innerText(), /PlayLab ships/);
      assert.ok(abortedTeams.includes("vibesquad"), `Expected vibesquad request to be aborted, got ${JSON.stringify(abortedTeams)}`);
      await context.close();
    }

    // 11. L1: Waves shows promiseError in .tl-notice and its Retry refreshes promises
    {
      let calls = 0;
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
        initScript: makeInitScript(`
          localStorage.setItem("vs.skin", "off");
          localStorage.setItem("vs.timeline.view.v2", "waves");
          localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "timeline");
        `),
        routeHandlers: makeRoutes((r) => {
          calls += 1;
          if (calls === 1) {
            return r.fulfill({ status: 500, json: { error: "waves fail" } });
          }
          return r.fulfill({ json: makeDemoPromisesPayload() });
        }),
        url,
      });

      const notice = page.locator(".tl-notice");
      await notice.waitFor({ state: "visible", timeout: 20_000 });
      assert.match(await notice.innerText(), /could not load/i);
      await notice.getByRole("button", { name: "Retry" }).click();
      await notice.waitFor({ state: "hidden", timeout: 20_000 });
      assert.equal(calls, 2);
      await page.getByTestId("pv-switch").waitFor({ state: "visible", timeout: 20_000 });
      await context.close();
    }
  });
});

test("Real vibesquad-ui promise fits all desktop/narrow viewports and passes screen checks (items 1-3, 5)", { skip, timeout: 120_000 }, async (t) => {
  const realPayload = loadRealUiPromisePayload();
  const desktopViewports = [
    { width: 1440, height: 900 },
    { width: 1920, height: 1080 },
    { width: 2560, height: 1440 },
    { width: 3200, height: 1800 },
  ];
  const allViewports = [
    ...desktopViewports,
    { width: 900, height: 900 },
    { width: 640, height: 900 },
  ];

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDistWithWebp }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`;
    const failures = [];
    const check = (cond, msg) => {
      if (!cond) failures.push(msg);
    };

    for (const theme of ["dark", "light"]) {
      for (const vp of allViewports) {
        const isDesktop = vp.width >= 1440;
        const { page, context } = await openPage({
          contextOptions: { viewport: vp, colorScheme: theme },
          initScript: makeInitScript(`
            localStorage.setItem("vs.theme", ${JSON.stringify(theme)});
            localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");
          `),
          routeHandlers: makeRoutes((r) => r.fulfill({ json: realPayload })),
          url,
        });
        await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });

        // Item 1: Map shows all 15 parts with no scroll on desktop viewports.
        const mapCheck = await page.evaluate(() => {
          const sc = document.querySelector(".pv-map-scroll");
          const scRect = sc?.getBoundingClientRect();
          const btns = [...document.querySelectorAll("[data-pv-part-btn]")];
          const cutOff = !scRect
            ? ["no-scroll-el"]
            : btns
                .filter((el) => {
                  const r = el.getBoundingClientRect();
                  return r.top < scRect.top - 2 || r.bottom > scRect.bottom + 2 || r.right > scRect.right + 2;
                })
                .map((el) => el.getAttribute("data-pv-part-btn"));
          return {
            partsCount: btns.length,
            overflowY: sc ? sc.scrollHeight - sc.clientHeight : 999,
            overflowX: sc ? sc.scrollWidth - sc.clientWidth : 999,
            cutOff,
          };
        });
        check(mapCheck.partsCount === 15, `Expected 15 parts at ${vp.width}x${vp.height} ${theme}, got ${mapCheck.partsCount}`);
        if (isDesktop) {
          check(
            mapCheck.overflowY <= 2,
            `Item 1: Map overflowY=${mapCheck.overflowY}px at ${vp.width}x${vp.height} ${theme} (cutOff=${mapCheck.cutOff.join(",")})`,
          );
          check(
            mapCheck.overflowX <= 2,
            `Item 1: Map overflowX=${mapCheck.overflowX}px at ${vp.width}x${vp.height} ${theme}`,
          );
          check(
            mapCheck.cutOff.length === 0,
            `Item 1: Map clipped parts at ${vp.width}x${vp.height} ${theme}: ${mapCheck.cutOff.join(", ")}`,
          );
        }

        // Item 5: At 900x900, if the drawer overlaps card titles it must render a clickable dimmed backdrop.
        if (vp.width === 900 && vp.height === 900) {
          await page.getByTestId("pv-map-part-timeline").click();
          await page.getByTestId("pv-map-drawer").waitFor({ state: "visible" });
          const drawerCheck = await page.evaluate(() => {
            const drawer = document.querySelector(".pv-map-drawer");
            const backdrop = document.querySelector(".pv-map-backdrop");
            const dRect = drawer?.getBoundingClientRect();
            const cards = [...document.querySelectorAll(".pv-part-card")];
            const overlapped = !dRect
              ? []
              : cards
                  .filter((el) => {
                    const r = el.getBoundingClientRect();
                    return r.right > dRect.left + 1 && r.left < dRect.right - 1 && r.bottom > dRect.top + 1 && r.top < dRect.bottom - 1;
                  })
                  .map((el) => el.getAttribute("data-pv-part-card"));
            const bdStyle = backdrop ? getComputedStyle(backdrop) : null;
            const bdRect = backdrop?.getBoundingClientRect();
            return {
              overlapped,
              backdropVisible:
                Boolean(bdStyle && bdRect) &&
                bdStyle.display !== "none" &&
                bdStyle.visibility !== "hidden" &&
                bdRect.width > 100 &&
                bdRect.height > 100 &&
                bdStyle.backgroundColor !== "rgba(0, 0, 0, 0)",
            };
          });
          if (drawerCheck.overlapped.length > 0) {
            check(
              drawerCheck.backdropVisible,
              `Item 5: Map drawer covers ${drawerCheck.overlapped.join(",")} at ${vp.width}x${vp.height} ${theme} without a visible backdrop`,
            );
            if (drawerCheck.backdropVisible) {
              await page.getByTestId("pv-map-backdrop").click({ position: { x: 20, y: 20 } });
              await page.getByTestId("pv-map-drawer").waitFor({ state: "hidden" });
            } else {
              await page.getByTestId("pv-detail-close").click();
              await page.getByTestId("pv-map-drawer").waitFor({ state: "hidden" });
            }
          } else {
            await page.getByTestId("pv-detail-close").click();
            await page.getByTestId("pv-map-drawer").waitFor({ state: "hidden" });
          }
        }

        // Switch to Donut and check items 2 & 3.
        await openOtherAndSelect(page, "donut");
        await page.getByTestId("pv-donut-view").waitFor({ state: "visible" });

        const donutCheck = await page.evaluate(() => {
          const wrap = document.querySelector(".pv-donut-wrap");
          const detailCol = document.querySelector(".pv-donut-detail-col");
          const svg = document.querySelector(".pv-donut-svg");
          const center = document.querySelector(".pv-donut-center");
          const kpiBig = center?.querySelector(".pv-kpi-big");
          const svgRect = svg?.getBoundingClientRect();
          const kpiRect = kpiBig?.getBoundingClientRect();
          const centerRect = center?.getBoundingClientRect();
          const scale = svgRect ? svgRect.width / 700 : 1;
          const cx = svgRect ? svgRect.left + svgRect.width / 2 : 0;
          const cy = svgRect ? svgRect.top + svgRect.height / 2 : 0;
          const innerR = 94 * scale;
          const maxCornerDist = (rect) => {
            if (!rect) return 9999;
            const corners = [
              [rect.left, rect.top],
              [rect.right, rect.top],
              [rect.left, rect.bottom],
              [rect.right, rect.bottom],
            ];
            return Math.max(...corners.map(([x, y]) => Math.hypot(x - cx, y - cy)));
          };
          const missingEls = [...document.querySelectorAll(".pv-still-open-missing")];
          const truncatedStillOpen = missingEls
            .map((el) => {
              const cs = getComputedStyle(el);
              return {
                text: el.textContent ?? "",
                scrollW: el.scrollWidth,
                clientW: el.clientWidth,
                whiteSpace: cs.whiteSpace,
                textOverflow: cs.textOverflow,
              };
            })
            .filter((item) => item.whiteSpace === "nowrap" || item.textOverflow === "ellipsis" || item.scrollW > item.clientW + 1);
          return {
            innerR,
            kpiCornerDist: maxCornerDist(kpiRect),
            centerCornerDist: maxCornerDist(centerRect),
            kpiText: kpiBig?.textContent ?? "",
            wrapOverflowY: wrap ? wrap.scrollHeight - wrap.clientHeight : 999,
            detailOverflowY: detailCol ? detailCol.scrollHeight - detailCol.clientHeight : 999,
            truncatedStillOpen,
            missingCount: missingEls.length,
          };
        });

        // Item 2: Donut center text fits strictly inside the inner ring.
        check(
          donutCheck.kpiCornerDist <= donutCheck.innerR - 1,
          `Item 2: Donut center KPI (${donutCheck.kpiText}) overlaps ring at ${vp.width}x${vp.height} ${theme}: cornerDist=${donutCheck.kpiCornerDist.toFixed(1)} > innerR=${donutCheck.innerR.toFixed(1)}`,
        );
        check(
          donutCheck.centerCornerDist <= donutCheck.innerR - 1,
          `Item 2: Donut center block overlaps ring at ${vp.width}x${vp.height} ${theme}: cornerDist=${donutCheck.centerCornerDist.toFixed(1)} > innerR=${donutCheck.innerR.toFixed(1)}`,
        );

        // Item 3: Still open missing text wraps with no ellipsis/clipping, and fits without scrolling on 900x900 and desktop.
        check(donutCheck.missingCount > 0, `Expected open parts in real vibesquad-ui.json at ${vp.width}x${vp.height} ${theme}`);
        check(
          donutCheck.truncatedStillOpen.length === 0,
          `Item 3: Donut Still open clipped/nowrap at ${vp.width}x${vp.height} ${theme}: ${JSON.stringify(donutCheck.truncatedStillOpen)}`,
        );
        if (vp.width >= 900) {
          check(
            donutCheck.wrapOverflowY <= 2,
            `Item 3: Donut wrap overflowY=${donutCheck.wrapOverflowY}px at ${vp.width}x${vp.height} ${theme}`,
          );
          check(
            donutCheck.detailOverflowY <= 2,
            `Item 3: Donut detail col overflowY=${donutCheck.detailOverflowY}px at ${vp.width}x${vp.height} ${theme}`,
          );
        }

        await context.close();
      }
    }

    assert.deepEqual(failures, [], `Screen checks failed:\n${failures.join("\n")}`);
  });
});

// Shared helper run inside the browser to measure real rendered contrast, overlap, clipping, and readability.
const MEASURE_HELPERS_SRC = `
  const __parseCanvas = document.createElement("canvas");
  __parseCanvas.width = 1;
  __parseCanvas.height = 1;
  const __parseCtx = __parseCanvas.getContext("2d", { willReadFrequently: true });

  function parseColor(cssColor) {
    if (!cssColor || cssColor === "transparent") return [0, 0, 0, 0];
    const rgba = cssColor.match(/^rgba?\\(([^)]+)\\)$/i);
    if (rgba) {
      const parts = rgba[1].split(/[\\s,/]+/).filter(Boolean).map(Number);
      if (parts.length >= 3 && parts.every(Number.isFinite)) {
        return [parts[0], parts[1], parts[2], parts.length >= 4 ? parts[3] : 1];
      }
    }
    const srgb = cssColor.match(/^color\\(srgb\\s+([^)]+)\\)$/i);
    if (srgb) {
      const parts = srgb[1].split(/[\\s/]+/).filter(Boolean).map(Number);
      if (parts.length >= 3 && parts.every(Number.isFinite)) {
        return [
          Math.max(0, Math.min(255, parts[0] * 255)),
          Math.max(0, Math.min(255, parts[1] * 255)),
          Math.max(0, Math.min(255, parts[2] * 255)),
          parts.length >= 4 ? Math.max(0, Math.min(1, parts[3])) : 1,
        ];
      }
    }
    __parseCtx.clearRect(0, 0, 1, 1);
    __parseCtx.fillStyle = "rgba(0,0,0,0)";
    __parseCtx.fillStyle = cssColor;
    __parseCtx.fillRect(0, 0, 1, 1);
    const d = __parseCtx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  }

  function compositeOver(fg, bg) {
    const a = fg[3] + bg[3] * (1 - fg[3]);
    if (a <= 0) return [0, 0, 0, 0];
    return [
      (fg[0] * fg[3] + bg[0] * bg[3] * (1 - fg[3])) / a,
      (fg[1] * fg[3] + bg[1] * bg[3] * (1 - fg[3])) / a,
      (fg[2] * fg[3] + bg[2] * bg[3] * (1 - fg[3])) / a,
      a,
    ];
  }

  function effectiveBg(el) {
    const chain = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      chain.push(parseColor(getComputedStyle(cur).backgroundColor));
      cur = cur.parentElement;
    }
    const isLight = document.documentElement.dataset.theme === "light";
    let acc = isLight ? [255, 255, 255, 1] : [0, 0, 0, 1];
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      acc = compositeOver(chain[i], acc);
    }
    return acc;
  }

  function luminance([r, g, b]) {
    const toLin = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
  }

  function contrastRatio(el) {
    const bg = effectiveBg(el);
    const fgRaw = parseColor(getComputedStyle(el).color);
    const fg = compositeOver(fgRaw, bg);
    const l1 = luminance(fg);
    const l2 = luminance(bg);
    return {
      ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05),
      fg: fg.map((v, i) => (i < 3 ? Math.round(v) : Number(v.toFixed(2)))),
      bg: bg.map((v, i) => (i < 3 ? Math.round(v) : Number(v.toFixed(2)))),
      fontSize: parseFloat(getComputedStyle(el).fontSize),
      fontWeight: parseInt(getComputedStyle(el).fontWeight, 10) || 400,
    };
  }

  function rectsOverlap(a, b, tol = 1.5) {
    return a.right > b.left + tol && a.left < b.right - tol && a.bottom > b.top + tol && a.top < b.bottom - tol;
  }

  function rectOutside(inner, outer, tol = 2) {
    return (
      inner.left < outer.left - tol ||
      inner.right > outer.right + tol ||
      inner.top < outer.top - tol ||
      inner.bottom > outer.bottom + tol
    );
  }

  function isElVisible(el) {
    if (!el) return false;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function minRequiredContrast(fontSize, fontWeight) {
    if (fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700)) return 3.0;
    return 4.5;
  }
`;

test("Map and Donut fit cleanly at 1920x1200, 3200x1440, and widths 1100/1150/1200 (dark and light)", { skip, timeout: 120_000 }, async (t) => {
  const realPayload = loadRealUiPromisePayload();
  const shotsRoot = process.env.VS_TEST_SHOTS_DIR || "";
  if (shotsRoot) fs.mkdirSync(shotsRoot, { recursive: true });

  const viewports = [
    { width: 1920, height: 1200 },
    { width: 3200, height: 1440 },
    { width: 1100, height: 900 },
    { width: 1150, height: 900 },
    { width: 1200, height: 900 },
  ];

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDistWithWebp }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`;
    const failures = [];
    const check = (cond, msg) => {
      if (!cond) failures.push(msg);
    };

    for (const theme of ["dark", "light"]) {
      for (const vp of viewports) {
        const tag = `${vp.width}x${vp.height} ${theme}`;
        const { page, context } = await openPage({
          contextOptions: { viewport: vp, colorScheme: theme },
          initScript: makeInitScript(`
            localStorage.setItem("vs.theme", ${JSON.stringify(theme)});
            localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");
          `),
          routeHandlers: makeRoutes((r) => r.fulfill({ json: realPayload })),
          url,
        });

        await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
        await page.evaluate(() => document.fonts?.ready);
        await page.waitForTimeout(150);

        if (shotsRoot && theme === "dark" && ((vp.width === 1920 && vp.height === 1200) || (vp.width === 3200 && vp.height === 1440))) {
          await page.screenshot({ path: path.join(shotsRoot, `map-${vp.width}x${vp.height}.png`) });
        }

        // Map measurements
        const mapReport = await page.evaluate((helpersSrc) => {
          eval(helpersSrc);
          const doc = document.documentElement;
          const win = document.querySelector(".pv-win");
          const bodyScroll = document.querySelector(".pv-body-scroll");
          const sc = document.querySelector(".pv-map-scroll");
          const mainEl = document.querySelector(".pv-main");
          const othersEl = document.querySelector(".pv-others");
          const vpRect = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
          const scRect = sc?.getBoundingClientRect();
          const winRect = win?.getBoundingClientRect();

          const partBtns = [...document.querySelectorAll("[data-pv-part-btn]")];
          const groupBoxes = [...document.querySelectorAll("[data-pv-group-box]")];
          const promiseCard = document.querySelector("[data-pv-promise-card]");
          const promiseRect = promiseCard?.getBoundingClientRect();
          const promiseKpi = promiseCard?.querySelector(".pv-kpi-big");
          const kpiClipped = Boolean(
            promiseCard &&
              promiseKpi &&
              rectOutside(promiseKpi.getBoundingClientRect(), promiseCard.getBoundingClientRect(), -1),
          );

          const clippedParts = scRect
            ? partBtns.filter((el) => rectOutside(el.getBoundingClientRect(), scRect)).map((el) => el.getAttribute("data-pv-part-btn"))
            : ["missing-scroll"];
          const clippedViewport = partBtns
            .filter((el) => rectOutside(el.getBoundingClientRect(), vpRect))
            .map((el) => el.getAttribute("data-pv-part-btn"));

          const truncatedNames = [...document.querySelectorAll(".pv-part-name")].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent?.trim());
          const truncatedStatus = [...document.querySelectorAll(".pv-part-status")].filter((el) => el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent?.trim());
          const truncatedGroups = [...document.querySelectorAll(".pv-group-title")].filter((el) => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1).map((el) => el.textContent?.trim());

          const overlaps = [];
          const gRects = groupBoxes.map((el) => ({ id: el.getAttribute("data-pv-group-box"), rect: el.getBoundingClientRect() }));
          for (let i = 0; i < gRects.length; i += 1) {
            if (promiseRect && rectsOverlap(promiseRect, gRects[i].rect)) overlaps.push(`promise↔group:${gRects[i].id}`);
            for (let j = i + 1; j < gRects.length; j += 1) {
              if (rectsOverlap(gRects[i].rect, gRects[j].rect)) overlaps.push(`group:${gRects[i].id}↔group:${gRects[j].id}`);
            }
          }
          const pRects = partBtns.map((el) => ({ id: el.getAttribute("data-pv-part-btn"), rect: el.getBoundingClientRect() }));
          for (let i = 0; i < pRects.length; i += 1) {
            if (promiseRect && rectsOverlap(promiseRect, pRects[i].rect)) overlaps.push(`promise↔part:${pRects[i].id}`);
            for (const g of gRects) {
              if (rectsOverlap(g.rect, pRects[i].rect)) overlaps.push(`group:${g.id}↔part:${pRects[i].id}`);
            }
            for (let j = i + 1; j < pRects.length; j += 1) {
              if (rectsOverlap(pRects[i].rect, pRects[j].rect)) overlaps.push(`part:${pRects[i].id}↔part:${pRects[j].id}`);
            }
          }
          for (const row of partBtns) {
            const card = row.querySelector(".pv-part-card");
            const meta = row.querySelector(".pv-part-meta");
            const thumb = row.querySelector(".pv-thumb");
            const name = row.querySelector(".pv-part-name");
            const worker = row.querySelector(".pv-worker-sprite-sm");
            const pid = row.getAttribute("data-pv-part-btn");
            if (card && meta && rectsOverlap(card.getBoundingClientRect(), meta.getBoundingClientRect())) {
              overlaps.push(`card↔meta:${pid}`);
            }
            if (thumb && name && rectsOverlap(thumb.getBoundingClientRect(), name.getBoundingClientRect())) {
              overlaps.push(`thumb↔name:${pid}`);
            }
            if (worker && name && rectsOverlap(worker.getBoundingClientRect(), name.getBoundingClientRect())) {
              overlaps.push(`worker↔name:${pid}`);
            }
          }
          if (mainEl && othersEl && rectsOverlap(mainEl.getBoundingClientRect(), othersEl.getBoundingClientRect())) {
            overlaps.push("main↔others");
          }

          const labelSelectors = [
            ".pv-promise-card-title",
            ".pv-promise-card-detail",
            ".pv-kpi-big",
            ".pv-kpi-sub",
            ".pv-group-title",
            ".pv-group-status",
            ".pv-part-name",
            ".pv-part-status",
            ".pv-other-name",
            ".pv-other-count",
          ];
          const readabilityIssues = [];
          for (const sel of labelSelectors) {
            for (const el of document.querySelectorAll(sel)) {
              if (!isElVisible(el) || !el.textContent?.trim()) continue;
              const c = contrastRatio(el);
              const minC = minRequiredContrast(c.fontSize, c.fontWeight);
              if (c.fontSize < 10) {
                readabilityIssues.push(`${sel}("${el.textContent.trim().slice(0, 24)}"): fontSize=${c.fontSize}px`);
              }
              if (c.ratio < minC) {
                readabilityIssues.push(`${sel}("${el.textContent.trim().slice(0, 24)}"): contrast=${c.ratio.toFixed(2)}<${minC} fg=rgb(${c.fg.slice(0, 3)}) bg=rgb(${c.bg.slice(0, 3)})`);
              }
            }
          }

          // Check whether Map drawer overlaps cards without a backdrop at this width.
          return {
            winW: Math.round(winRect?.width ?? 0),
            pageOverflowY: doc.scrollHeight - doc.clientHeight,
            pageOverflowX: doc.scrollWidth - doc.clientWidth,
            winOverflowY: win ? win.scrollHeight - win.clientHeight : 999,
            winOverflowX: win ? win.scrollWidth - win.clientWidth : 999,
            bodyOverflowY: bodyScroll ? bodyScroll.scrollHeight - bodyScroll.clientHeight : 999,
            mapOverflowY: sc ? sc.scrollHeight - sc.clientHeight : 999,
            mapOverflowX: sc ? sc.scrollWidth - sc.clientWidth : 999,
            partsCount: partBtns.length,
            clippedParts,
            clippedViewport,
            kpiClipped,
            truncatedNames,
            truncatedStatus,
            truncatedGroups,
            overlaps,
            readabilityIssues,
          };
        }, MEASURE_HELPERS_SRC);

        check(mapReport.partsCount === 15, `Map ${tag}: expected 15 parts, got ${mapReport.partsCount}`);
        check(mapReport.pageOverflowY <= 2 && mapReport.pageOverflowX <= 2, `Map ${tag}: page scroll Y=${mapReport.pageOverflowY} X=${mapReport.pageOverflowX}`);
        check(mapReport.winOverflowY <= 2 && mapReport.winOverflowX <= 2, `Map ${tag}: .pv-win overflow Y=${mapReport.winOverflowY} X=${mapReport.winOverflowX}`);
        check(mapReport.bodyOverflowY <= 2, `Map ${tag}: .pv-body-scroll overflowY=${mapReport.bodyOverflowY}`);
        check(mapReport.mapOverflowY <= 2 && mapReport.mapOverflowX <= 2, `Map ${tag}: .pv-map-scroll overflow Y=${mapReport.mapOverflowY} X=${mapReport.mapOverflowX} (pv-win w=${mapReport.winW})`);
        check(mapReport.clippedParts.length === 0, `Map ${tag}: clipped parts inside scroll: ${mapReport.clippedParts.join(", ")}`);
        check(mapReport.clippedViewport.length === 0, `Map ${tag}: clipped parts outside viewport: ${mapReport.clippedViewport.join(", ")}`);
        check(!mapReport.kpiClipped, `Map ${tag}: promise card KPI overflows card border`);
        check(mapReport.truncatedNames.length === 0, `Map ${tag}: truncated part names: ${mapReport.truncatedNames.join(", ")}`);
        check(mapReport.truncatedStatus.length === 0, `Map ${tag}: truncated part statuses: ${mapReport.truncatedStatus.join(", ")}`);
        check(mapReport.truncatedGroups.length === 0, `Map ${tag}: truncated group titles: ${mapReport.truncatedGroups.join(", ")}`);
        check(mapReport.overlaps.length === 0, `Map ${tag}: overlaps: ${mapReport.overlaps.join(", ")}`);
        check(mapReport.readabilityIssues.length === 0, `Map ${tag}: readability issues: ${mapReport.readabilityIssues.join("; ")}`);

        // Switch to Donut and measure everything
        await openOtherAndSelect(page, "donut");
        await page.getByTestId("pv-donut-view").waitFor({ state: "visible" });
        await page.evaluate(() => document.fonts?.ready);
        await page.waitForTimeout(150);

        if (shotsRoot && theme === "dark" && ((vp.width === 1920 && vp.height === 1200) || (vp.width === 3200 && vp.height === 1440))) {
          await page.screenshot({ path: path.join(shotsRoot, `donut-${vp.width}x${vp.height}.png`) });
        }

        const donutReport = await page.evaluate((helpersSrc) => {
          eval(helpersSrc);
          const doc = document.documentElement;
          const win = document.querySelector(".pv-win");
          const bodyScroll = document.querySelector(".pv-body-scroll");
          const wrap = document.querySelector(".pv-donut-wrap");
          const stage = document.querySelector(".pv-donut-stage");
          const header = document.querySelector(".pv-donut-header");
          const detailCol = document.querySelector(".pv-donut-detail-col");
          const mainEl = document.querySelector(".pv-main");
          const othersEl = document.querySelector(".pv-others");
          const svg = document.querySelector(".pv-donut-svg");
          const center = document.querySelector(".pv-donut-center");
          const kpiBig = center?.querySelector(".pv-kpi-big");
          const vpRect = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
          const wrapRect = wrap?.getBoundingClientRect();
          const stageRect = stage?.getBoundingClientRect();
          const headerRect = header?.getBoundingClientRect();
          const detailRect = detailCol?.getBoundingClientRect();
          const svgRect = svg?.getBoundingClientRect();
          const kpiRect = kpiBig?.getBoundingClientRect();
          const centerRect = center?.getBoundingClientRect();
          const scale = svgRect ? svgRect.width / 700 : 1;
          const cx = svgRect ? svgRect.left + svgRect.width / 2 : 0;
          const cy = svgRect ? svgRect.top + svgRect.height / 2 : 0;
          const innerR = 94 * scale;
          const outerR = 172 * scale;
          const maxCornerDist = (rect) => {
            if (!rect) return 9999;
            return Math.max(
              Math.hypot(rect.left - cx, rect.top - cy),
              Math.hypot(rect.right - cx, rect.top - cy),
              Math.hypot(rect.left - cx, rect.bottom - cy),
              Math.hypot(rect.right - cx, rect.bottom - cy),
            );
          };
          const minDistToRect = (rect) => {
            const dx = Math.max(rect.left - cx, 0, cx - rect.right);
            const dy = Math.max(rect.top - cy, 0, cy - rect.bottom);
            return Math.hypot(dx, dy);
          };

          const labels = [...document.querySelectorAll(".pv-donut-label")];
          const labelRects = labels.map((el) => ({
            text: el.textContent?.trim() ?? "",
            rect: el.getBoundingClientRect(),
          }));

          const clippedLabels = [];
          const overlaps = [];
          for (let i = 0; i < labelRects.length; i += 1) {
            const { text, rect } = labelRects[i];
            if (wrapRect && rectOutside(rect, wrapRect)) clippedLabels.push(`${text} (outside wrap)`);
            if (rectOutside(rect, vpRect)) clippedLabels.push(`${text} (outside viewport)`);
            if (stageRect && rectOutside(rect, stageRect, 4)) clippedLabels.push(`${text} (outside stage by >4px)`);
            const distToRing = minDistToRect(rect);
            if (distToRing < outerR - 2) {
              overlaps.push(`label:${text}↔ring(dist=${distToRing.toFixed(1)}<outerR=${outerR.toFixed(1)})`);
            }
            if (headerRect && rectsOverlap(rect, headerRect)) overlaps.push(`label:${text}↔header`);
            if (detailRect && rectsOverlap(rect, detailRect)) overlaps.push(`label:${text}↔detailCol`);
            for (let j = i + 1; j < labelRects.length; j += 1) {
              if (rectsOverlap(rect, labelRects[j].rect)) overlaps.push(`label:${text}↔label:${labelRects[j].text}`);
            }
          }
          if (mainEl && othersEl && rectsOverlap(mainEl.getBoundingClientRect(), othersEl.getBoundingClientRect())) {
            overlaps.push("main↔others");
          }

          const truncatedStillOpen = [...document.querySelectorAll(".pv-still-open-missing")]
            .filter((el) => {
              const cs = getComputedStyle(el);
              return cs.whiteSpace === "nowrap" || cs.textOverflow === "ellipsis" || el.scrollWidth > el.clientWidth + 1;
            })
            .map((el) => el.textContent?.trim() ?? "");

          const labelSelectors = [
            ".pv-donut-title",
            ".pv-donut-detail",
            ".pv-donut-center .pv-kpi-big",
            ".pv-donut-center .pv-kpi-sub",
            ".pv-donut-label",
            ".pv-detail-title",
            ".pv-detail-state",
            ".pv-piece-item",
            ".pv-still-open-head",
            ".pv-still-open-name",
            ".pv-still-open-missing",
            ".pv-other-name",
            ".pv-other-count",
          ];
          const readabilityIssues = [];
          for (const sel of labelSelectors) {
            for (const el of document.querySelectorAll(sel)) {
              if (!isElVisible(el) || !el.textContent?.trim()) continue;
              const c = contrastRatio(el);
              const minC = minRequiredContrast(c.fontSize, c.fontWeight);
              if (c.fontSize < 10) {
                readabilityIssues.push(`${sel}("${el.textContent.trim().slice(0, 24)}"): fontSize=${c.fontSize}px`);
              }
              if (c.ratio < minC) {
                readabilityIssues.push(`${sel}("${el.textContent.trim().slice(0, 24)}"): contrast=${c.ratio.toFixed(2)}<${minC} fg=rgb(${c.fg.slice(0, 3)}) bg=rgb(${c.bg.slice(0, 3)})`);
              }
            }
          }

          return {
            winW: Math.round(win?.getBoundingClientRect().width ?? 0),
            pageOverflowY: doc.scrollHeight - doc.clientHeight,
            pageOverflowX: doc.scrollWidth - doc.clientWidth,
            winOverflowY: win ? win.scrollHeight - win.clientHeight : 999,
            winOverflowX: win ? win.scrollWidth - win.clientWidth : 999,
            bodyOverflowY: bodyScroll ? bodyScroll.scrollHeight - bodyScroll.clientHeight : 999,
            wrapOverflowY: wrap ? wrap.scrollHeight - wrap.clientHeight : 999,
            wrapOverflowX: wrap ? wrap.scrollWidth - wrap.clientWidth : 999,
            detailOverflowY: detailCol ? detailCol.scrollHeight - detailCol.clientHeight : 999,
            innerR,
            kpiCornerDist: maxCornerDist(kpiRect),
            centerCornerDist: maxCornerDist(centerRect),
            labelCount: labels.length,
            clippedLabels,
            overlaps,
            truncatedStillOpen,
            readabilityIssues,
          };
        }, MEASURE_HELPERS_SRC);

        check(donutReport.labelCount === 15, `Donut ${tag}: expected 15 radial labels, got ${donutReport.labelCount}`);
        check(donutReport.pageOverflowY <= 2 && donutReport.pageOverflowX <= 2, `Donut ${tag}: page scroll Y=${donutReport.pageOverflowY} X=${donutReport.pageOverflowX}`);
        check(donutReport.winOverflowY <= 2 && donutReport.winOverflowX <= 2, `Donut ${tag}: .pv-win overflow Y=${donutReport.winOverflowY} X=${donutReport.winOverflowX}`);
        check(donutReport.bodyOverflowY <= 2, `Donut ${tag}: .pv-body-scroll overflowY=${donutReport.bodyOverflowY}`);
        check(donutReport.wrapOverflowY <= 2 && donutReport.wrapOverflowX <= 2, `Donut ${tag}: .pv-donut-wrap overflow Y=${donutReport.wrapOverflowY} X=${donutReport.wrapOverflowX} (pv-win w=${donutReport.winW})`);
        check(donutReport.detailOverflowY <= 2, `Donut ${tag}: .pv-donut-detail-col overflowY=${donutReport.detailOverflowY}`);
        check(donutReport.kpiCornerDist <= donutReport.innerR - 1, `Donut ${tag}: KPI overlaps inner ring (${donutReport.kpiCornerDist.toFixed(1)} > ${donutReport.innerR.toFixed(1)})`);
        check(donutReport.centerCornerDist <= donutReport.innerR - 1, `Donut ${tag}: center block overlaps inner ring (${donutReport.centerCornerDist.toFixed(1)} > ${donutReport.innerR.toFixed(1)})`);
        check(donutReport.clippedLabels.length === 0, `Donut ${tag}: clipped labels: ${donutReport.clippedLabels.join(", ")}`);
        check(donutReport.overlaps.length === 0, `Donut ${tag}: overlaps: ${donutReport.overlaps.join(", ")}`);
        check(donutReport.truncatedStillOpen.length === 0, `Donut ${tag}: truncated still open: ${donutReport.truncatedStillOpen.join(", ")}`);
        check(donutReport.readabilityIssues.length === 0, `Donut ${tag}: readability issues: ${donutReport.readabilityIssues.join("; ")}`);

        await context.close();
      }
    }

    assert.deepEqual(failures, [], `Size checks failed:\n${failures.join("\n")}`);
  });
});

test("Map drawer traps keyboard focus away from content behind backdrop, closes on Escape, and restores focus", { skip, timeout: 120_000 }, async (t) => {
  const realPayload = loadRealUiPromisePayload();

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDistWithWebp }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`;

    for (const vp of [{ width: 900, height: 900 }, { width: 390, height: 844 }]) {
      const isPhone = vp.width <= 390;
      const init = makeInitScript(`
        localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");
        ${isPhone ? 'Object.defineProperty(window, "innerWidth", { get: () => 1200, configurable: true });' : ""}
      `);
      const { page, context } = await openPage({
        contextOptions: { viewport: vp, colorScheme: "dark" },
        initScript: init,
        routeHandlers: makeRoutes((r) => r.fulfill({ json: realPayload })),
        url,
      });
      if (isPhone) {
        await page.addStyleTag({ content: ".pv-win { position: fixed !important; inset: 0 !important; z-index: 9999 !important; height: 100vh !important; }" });
      }

      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      const trigger = page.getByTestId("pv-map-part-timeline");
      await trigger.focus();
      await page.keyboard.press("Enter");

      const drawer = page.getByTestId("pv-map-drawer");
      await drawer.waitFor({ state: "visible" });
      await page.getByTestId("pv-map-backdrop").waitFor({ state: "visible" });
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-detail-close");

      // Confirm backdrop actually covers pixels behind the drawer.
      const backdropOk = await page.evaluate(() => {
        const bd = document.querySelector(".pv-map-backdrop");
        if (!bd) return false;
        const r = bd.getBoundingClientRect();
        const cs = getComputedStyle(bd);
        return r.width > 100 && r.height > 100 && cs.display !== "none" && cs.visibility !== "hidden" && cs.backgroundColor !== "rgba(0, 0, 0, 0)";
      });
      assert.equal(backdropOk, true, `Expected visible backdrop at ${vp.width}x${vp.height}`);

      // Tab and Shift+Tab repeatedly — focus must NEVER escape the drawer to elements behind the backdrop.
      const escaped = [];
      for (let i = 0; i < 8; i += 1) {
        await page.keyboard.press("Tab");
        const info = await page.evaluate(() => {
          const d = document.querySelector(".pv-map-drawer");
          const ae = document.activeElement;
          return {
            inDrawer: Boolean(d && ae && d.contains(ae)),
            desc: ae ? `${ae.tagName.toLowerCase()}[data-testid=${ae.getAttribute("data-testid") || ""}] "${(ae.textContent || "").trim().slice(0, 30)}"` : "null",
          };
        });
        if (!info.inDrawer) escaped.push(`Tab #${i + 1} -> ${info.desc}`);
      }
      for (let i = 0; i < 8; i += 1) {
        await page.keyboard.press("Shift+Tab");
        const info = await page.evaluate(() => {
          const d = document.querySelector(".pv-map-drawer");
          const ae = document.activeElement;
          return {
            inDrawer: Boolean(d && ae && d.contains(ae)),
            desc: ae ? `${ae.tagName.toLowerCase()}[data-testid=${ae.getAttribute("data-testid") || ""}] "${(ae.textContent || "").trim().slice(0, 30)}"` : "null",
          };
        });
        if (!info.inDrawer) escaped.push(`Shift+Tab #${i + 1} -> ${info.desc}`);
      }
      assert.deepEqual(escaped, [], `Focus escaped drawer at ${vp.width}x${vp.height}:\n${escaped.join("\n")}`);

      // Escape closes drawer and returns focus to the button that opened it.
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "hidden" });
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-map-part-timeline");
      assert.equal(await page.getByTestId("shell-v2-timeline").isVisible(), true, "Escape must not close Timeline station");

      await context.close();
    }
  });
});

test("Map drawer Tab trap ignores chat, top bar, rail, and wide layout while blocking covered map content", { skip, timeout: 120_000 }, async (t) => {
  const demoPayload = makeDemoPromisesPayload();

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDistWithWebp }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`;

    // 1. Overlord chat beside Timeline with backdrop active (1200x900, container ~808px).
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1200, height: 900 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: demoPayload })),
        url,
      });

      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      const trigger = page.getByTestId("pv-map-part-timeline");
      await trigger.focus();
      await page.keyboard.press("Enter");
      const drawer = page.getByTestId("pv-map-drawer");
      await drawer.waitFor({ state: "visible" });
      await page.getByTestId("pv-map-backdrop").waitFor({ state: "visible" });
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-detail-close");

      // Tab from chat stays in normal chat order and never jumps into the drawer.
      const fullToggle = page.getByTestId("shell-v2-chat-full-toggle");
      await fullToggle.focus();
      await page.keyboard.press("Tab");
      const afterChatTab = await page.evaluate(() => {
        const chat = document.querySelector("#shell-v2-overlord-chat");
        const d = document.querySelector(".pv-map-drawer");
        const ae = document.activeElement;
        return {
          inChat: Boolean(chat && ae && chat.contains(ae)),
          inDrawer: Boolean(d && ae && d.contains(ae)),
          sameAsToggle: ae?.getAttribute("data-testid") === "shell-v2-chat-full-toggle",
          desc: ae ? `${ae.tagName.toLowerCase()}[${ae.getAttribute("data-testid") || ae.getAttribute("aria-label") || ""}] "${(ae.textContent || "").trim().slice(0, 30)}"` : "null",
        };
      });
      assert.equal(afterChatTab.inDrawer, false, `Tab from chat jumped into drawer: ${afterChatTab.desc}`);
      assert.equal(afterChatTab.inChat, true, `Tab from chat left chat unexpectedly: ${afterChatTab.desc}`);
      assert.equal(afterChatTab.sameAsToggle, false, "Tab from chat toggle did not move focus");

      // Shift+Tab moves back to the previous chat control normally.
      await page.keyboard.press("Shift+Tab");
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
        "shell-v2-chat-full-toggle",
        "Shift+Tab in chat did not return to previous control",
      );

      // Shift+Tab from Overlord message box stays inside chat.
      await page.locator('#shell-v2-overlord-chat textarea[aria-label="Message Overlord"]').focus();
      await page.keyboard.press("Shift+Tab");
      const afterComposerShiftTab = await page.evaluate(() => {
        const chat = document.querySelector("#shell-v2-overlord-chat");
        const d = document.querySelector(".pv-map-drawer");
        const ae = document.activeElement;
        return {
          inChat: Boolean(chat && ae && chat.contains(ae)),
          inDrawer: Boolean(d && ae && d.contains(ae)),
          isTextarea: ae?.tagName === "TEXTAREA",
        };
      });
      assert.equal(afterComposerShiftTab.inDrawer, false, "Shift+Tab from chat composer jumped into drawer");
      assert.equal(afterComposerShiftTab.inChat, true, "Shift+Tab from chat composer left chat");
      assert.equal(afterComposerShiftTab.isTextarea, false, "Shift+Tab from chat composer did not move focus");

      // Covered map content behind backdrop is not reachable by Tab from either side.
      await page.getByTestId("pv-other-views-btn").focus();
      await page.keyboard.press("Tab");
      const fromBeforeMap = await page.evaluate(() => {
        const sc = document.querySelector(".pv-map-scroll");
        const d = document.querySelector(".pv-map-drawer");
        const ae = document.activeElement;
        return {
          inCoveredMap: Boolean(sc && ae && sc.contains(ae)),
          inDrawer: Boolean(d && ae && d.contains(ae)),
        };
      });
      assert.equal(fromBeforeMap.inCoveredMap, false, "Tab from subbar entered covered map behind backdrop");
      assert.equal(fromBeforeMap.inDrawer, true, "Tab from subbar did not skip covered map into drawer");

      await page.getByTestId("pv-other-one-chat-solid").focus();
      await page.keyboard.press("Shift+Tab");
      const fromAfterMap = await page.evaluate(() => {
        const sc = document.querySelector(".pv-map-scroll");
        const d = document.querySelector(".pv-map-drawer");
        const ae = document.activeElement;
        return {
          inCoveredMap: Boolean(sc && ae && sc.contains(ae)),
          inDrawer: Boolean(d && ae && d.contains(ae)),
        };
      });
      assert.equal(fromAfterMap.inCoveredMap, false, "Shift+Tab from Other promises entered covered map behind backdrop");
      assert.equal(fromAfterMap.inDrawer, true, "Shift+Tab from Other promises did not skip covered map into drawer");

      // Lost focus on document.body while the drawer is the covering layer pulls back into drawer.
      await page.evaluate(() => { (document.activeElement instanceof HTMLElement) && document.activeElement.blur(); });
      assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
      await page.keyboard.press("Tab");
      assert.equal(
        await page.evaluate(() => Boolean(document.querySelector(".pv-map-drawer")?.contains(document.activeElement))),
        true,
        "Tab from body while drawer covers map did not focus drawer",
      );

      // Escape closes drawer and restores focus to the part button that opened it.
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "hidden" });
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-map-part-timeline");
      assert.equal(await page.getByTestId("shell-v2-timeline").isVisible(), true);
      await context.close();
    }

    // 2. 900x900 viewport: Tab in top bar and rail moves normally (never jumps into drawer).
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 900, height: 900 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: demoPayload })),
        url,
      });

      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByTestId("pv-map-part-timeline").focus();
      await page.keyboard.press("Enter");
      await page.getByTestId("pv-map-drawer").waitFor({ state: "visible" });
      await page.getByTestId("pv-map-backdrop").waitFor({ state: "visible" });

      // Top bar button (project switcher)
      const switcher = page.getByTestId("shell-v2-project-switcher");
      await switcher.focus();
      await page.keyboard.press("Tab");
      const afterTopbarTab = await page.evaluate(() => {
        const d = document.querySelector(".pv-map-drawer");
        const ae = document.activeElement;
        return {
          inDrawer: Boolean(d && ae && d.contains(ae)),
          moved: ae?.getAttribute("data-testid") !== "shell-v2-project-switcher",
          desc: ae ? `${ae.tagName.toLowerCase()}[${ae.getAttribute("data-testid") || ae.getAttribute("aria-label") || ""}]` : "null",
        };
      });
      assert.equal(afterTopbarTab.inDrawer, false, `Tab from top bar jumped into drawer: ${afterTopbarTab.desc}`);
      assert.equal(afterTopbarTab.moved, true, "Tab from top bar did not move focus");

      // Rail button (first visible enabled button in rail outside .pv-win)
      const railFocused = await page.evaluate(() => {
        const rail = document.querySelector(".shell-v2-rail, nav");
        if (!rail) return false;
        const btns = [...rail.querySelectorAll("button:not([disabled])")].filter((el) => {
          const cs = getComputedStyle(el);
          return cs.display !== "none" && cs.visibility !== "hidden" && el.getClientRects().length > 0;
        });
        if (!btns.length) return false;
        btns[0].focus();
        return document.activeElement === btns[0];
      });
      assert.equal(railFocused, true, "Expected a focusable button in the rail at 900x900");
      const railStart = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") || document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent?.trim() || "");
      await page.keyboard.press("Tab");
      const afterRailTab = await page.evaluate(() => {
        const d = document.querySelector(".pv-map-drawer");
        const ae = document.activeElement;
        return {
          inDrawer: Boolean(d && ae && d.contains(ae)),
          key: ae?.getAttribute("data-testid") || ae?.getAttribute("aria-label") || ae?.textContent?.trim() || "",
        };
      });
      assert.equal(afterRailTab.inDrawer, false, `Tab from rail jumped into drawer: ${afterRailTab.key}`);
      assert.notEqual(afterRailTab.key, railStart, "Tab from rail did not move focus");

      await context.close();
    }

    // 3. Wide layout (container > 960px, no backdrop): Tab is left alone.
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: demoPayload })),
        url,
      });

      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      const wideInfo = await page.evaluate(() => ({
        winW: Math.round(document.querySelector(".pv-win")?.getBoundingClientRect().width ?? 0),
      }));
      assert.ok(wideInfo.winW > 960, `Expected container width > 960px, got ${wideInfo.winW}px`);

      await page.getByTestId("pv-map-part-timeline").focus();
      await page.keyboard.press("Enter");
      const drawer = page.getByTestId("pv-map-drawer");
      await drawer.waitFor({ state: "visible" });
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-detail-close");

      const bdDisplay = await page.evaluate(() => {
        const bd = document.querySelector(".pv-map-backdrop");
        return bd ? getComputedStyle(bd).display : "none";
      });
      assert.equal(bdDisplay, "none", "Expected no backdrop on wide layout");

      // Forward Tab reaches the preview button, then leaves the drawer normally (into Other promises).
      await page.keyboard.press("Tab");
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
        "pv-preview-open",
        "Tab from drawer close should reach the full-size preview button",
      );
      await page.keyboard.press("Tab");
      const wideAfterTab = await page.evaluate(() => {
        const d = document.querySelector(".pv-map-drawer");
        const others = document.querySelector(".pv-others");
        const ae = document.activeElement;
        return {
          inDrawer: Boolean(d && ae && d.contains(ae)),
          inOthers: Boolean(others && ae && others.contains(ae)),
        };
      });
      assert.equal(wideAfterTab.inDrawer, false, "Tab on wide layout must not be trapped in drawer");
      assert.equal(wideAfterTab.inOthers, true, "Tab on wide layout should continue to Other promises");

      // Shift+Tab from drawer close returns into the uncovered map normally.
      await page.getByTestId("pv-detail-close").focus();
      await page.keyboard.press("Shift+Tab");
      const wideAfterShiftTab = await page.evaluate(() => {
        const sc = document.querySelector(".pv-map-scroll");
        const d = document.querySelector(".pv-map-drawer");
        const ae = document.activeElement;
        return {
          inDrawer: Boolean(d && ae && d.contains(ae)),
          inMap: Boolean(sc && ae && sc.contains(ae)),
        };
      });
      assert.equal(wideAfterShiftTab.inDrawer, false, "Shift+Tab on wide layout must not be trapped in drawer");
      assert.equal(wideAfterShiftTab.inMap, true, "Shift+Tab on wide layout should reach uncovered map");

      // Escape still closes drawer and restores focus.
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "hidden" });
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-map-part-timeline");
      await context.close();
    }
  });
});

test("Map drawer at container widths 701-820px fits cleanly, traps focus in drawer, and closes on Escape", { skip, timeout: 120_000 }, async (t) => {
  const demoPayload = makeDemoPromisesPayload();

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDistWithWebp }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`;

    for (const vp of [{ width: 1100, height: 900 }, { width: 1200, height: 900 }]) {
      const { page, context } = await openPage({
        contextOptions: { viewport: vp, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: demoPayload })),
        url,
      });

      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByTestId("pv-map-part-timeline").focus();
      await page.keyboard.press("Enter");
      const drawer = page.getByTestId("pv-map-drawer");
      await drawer.waitFor({ state: "visible" });
      await page.getByTestId("pv-map-backdrop").waitFor({ state: "visible" });
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-detail-close");

      const fit = await page.evaluate(() => {
        const win = document.querySelector(".pv-win");
        const wrap = document.querySelector(".pv-map-wrap");
        const d = document.querySelector(".pv-map-drawer");
        const bd = document.querySelector(".pv-map-backdrop");
        const closeBtn = document.querySelector("[data-testid='pv-detail-close']");
        const wRect = win?.getBoundingClientRect();
        const wrapRect = wrap?.getBoundingClientRect();
        const dRect = d?.getBoundingClientRect();
        const cRect = closeBtn?.getBoundingClientRect();
        const bdStyle = bd ? getComputedStyle(bd) : null;
        return {
          winW: Math.round(wRect?.width ?? 0),
          bdVisible: Boolean(bdStyle && bdStyle.display !== "none" && bdStyle.visibility !== "hidden"),
          bdPosition: bdStyle?.position ?? "",
          fitsWrapX: Boolean(dRect && wrapRect && dRect.left >= wrapRect.left - 1 && dRect.right <= wrapRect.right + 1),
          fitsWrapY: Boolean(dRect && wrapRect && dRect.top >= wrapRect.top - 1 && dRect.bottom <= wrapRect.bottom + 1),
          fitsViewport: Boolean(dRect && dRect.left >= 0 && dRect.top >= 0 && dRect.right <= window.innerWidth && dRect.bottom <= window.innerHeight),
          drawerOverflowX: d ? d.scrollWidth - d.clientWidth : 999,
          closeVisible: Boolean(cRect && dRect && cRect.left >= dRect.left && cRect.right <= dRect.right && cRect.top >= dRect.top && cRect.bottom <= dRect.bottom),
        };
      });

      assert.ok(fit.winW >= 701 && fit.winW <= 820, `Expected container width in 701-820px at ${vp.width}x${vp.height}, got ${fit.winW}px`);
      assert.equal(fit.bdVisible, true, `Expected visible backdrop at container ${fit.winW}px`);
      assert.equal(fit.bdPosition, "absolute", `Expected absolute backdrop covering map pane at container ${fit.winW}px`);
      assert.equal(fit.fitsWrapX, true, `Drawer overflows map wrap horizontally at container ${fit.winW}px`);
      assert.equal(fit.fitsWrapY, true, `Drawer overflows map wrap vertically at container ${fit.winW}px`);
      assert.equal(fit.fitsViewport, true, `Drawer overflows viewport at container ${fit.winW}px`);
      assert.ok(fit.drawerOverflowX <= 2, `Drawer scrolls horizontally by ${fit.drawerOverflowX}px at container ${fit.winW}px`);
      assert.equal(fit.closeVisible, true, `Close button clipped in drawer at container ${fit.winW}px`);

      // Focus stays trapped when pressing Tab / Shift+Tab inside drawer.
      for (const key of ["Tab", "Tab", "Shift+Tab", "Shift+Tab"]) {
        await page.keyboard.press(key);
        const inDrawer = await page.evaluate(() => Boolean(document.querySelector(".pv-map-drawer")?.contains(document.activeElement)));
        assert.equal(inDrawer, true, `${key} escaped drawer at container ${fit.winW}px`);
      }

      // Escape closes drawer and returns focus to the triggering part button.
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "hidden" });
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-map-part-timeline");
      assert.equal(await page.getByTestId("shell-v2-timeline").isVisible(), true);

      await context.close();
    }
  });
});

test("Error state Retry is visible, has >= 4.5:1 text contrast, and recovers after failed load (dark and light)", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDistWithWebp }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`;

    for (const theme of ["dark", "light"]) {
      // 1. Initial load 500 error -> Retry visible, contrast >= 4.5:1, recovers
      {
        let calls = 0;
        const { page, context } = await openPage({
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: theme },
          initScript: makeInitScript(`
            localStorage.setItem("vs.theme", ${JSON.stringify(theme)});
            localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");
          `),
          routeHandlers: makeRoutes((r) => {
            calls += 1;
            if (calls === 1) return r.fulfill({ status: 500, json: { error: "boom" } });
            return r.fulfill({ json: makeDemoPromisesPayload() });
          }),
          url,
        });

        await page.getByTestId("pv-error").waitFor({ state: "visible", timeout: 20_000 });
        const metrics = await page.evaluate((helpersSrc) => {
          eval(helpersSrc);
          const box = document.querySelector("[data-testid='pv-error']");
          const msg = box?.querySelector("p");
          const btn = box?.querySelector("button");
          const btnRect = btn?.getBoundingClientRect();
          const hit = btnRect ? document.elementFromPoint(btnRect.left + btnRect.width / 2, btnRect.top + btnRect.height / 2) : null;
          return {
            text: box?.innerText ?? "",
            msgContrast: msg ? contrastRatio(msg) : null,
            btnVisible: isElVisible(btn),
            btnInViewport: btnRect ? !rectOutside(btnRect, { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }) : false,
            btnNotOccluded: Boolean(btn && hit && (hit === btn || btn.contains(hit))),
            btnText: btn?.innerText?.trim() ?? "",
            btnContrast: btn ? contrastRatio(btn) : null,
            btnSize: btnRect ? { w: btnRect.width, h: btnRect.height } : null,
          };
        }, MEASURE_HELPERS_SRC);

        assert.match(metrics.text, /could not load/i, `${theme}: error message missing`);
        assert.doesNotMatch(metrics.text, /0 of 0/, `${theme}: error state must not say 0 of 0`);
        assert.equal(metrics.btnVisible, true, `${theme}: Retry button not visible`);
        assert.equal(metrics.btnInViewport, true, `${theme}: Retry button outside viewport`);
        assert.equal(metrics.btnNotOccluded, true, `${theme}: Retry button occluded`);
        assert.equal(metrics.btnText, "Retry", `${theme}: Retry button label mismatch`);
        assert.ok(metrics.btnSize && metrics.btnSize.w >= 40 && metrics.btnSize.h >= 24, `${theme}: Retry button too small: ${JSON.stringify(metrics.btnSize)}`);
        assert.ok(
          metrics.msgContrast && metrics.msgContrast.ratio >= 4.5,
          `${theme}: error message contrast ${metrics.msgContrast?.ratio?.toFixed(2)} < 4.5 (${JSON.stringify(metrics.msgContrast)})`,
        );
        assert.ok(
          metrics.btnContrast && metrics.btnContrast.ratio >= 4.5,
          `${theme}: Retry button contrast ${metrics.btnContrast?.ratio?.toFixed(2)} < 4.5 (${JSON.stringify(metrics.btnContrast)})`,
        );

        await page.getByTestId("pv-error").getByRole("button", { name: "Retry" }).click();
        await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
        assert.equal(await page.getByTestId("pv-error").count(), 0);
        assert.match(await page.getByTestId("pv-promise-count").innerText(), /9 of 15/);
        assert.equal(calls, 2);
        await context.close();
      }

      // 2. Refresh error banner (.tl-notice) after good load -> Retry visible, contrast >= 4.5:1, recovers
      {
        let calls = 0;
        const { page, context } = await openPage({
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: theme },
          initScript: makeInitScript(`
            localStorage.setItem("vs.theme", ${JSON.stringify(theme)});
            localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");
          `),
          routeHandlers: makeRoutes((r) => {
            calls += 1;
            if (calls === 2) return r.fulfill({ status: 500, json: { error: "poll boom" } });
            return r.fulfill({ json: makeDemoPromisesPayload() });
          }),
          url,
        });

        await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
        await page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));
        await page.getByTestId("pv-refresh-error").waitFor({ state: "visible", timeout: 20_000 });

        const metrics = await page.evaluate((helpersSrc) => {
          eval(helpersSrc);
          const box = document.querySelector("[data-testid='pv-refresh-error']");
          const msg = box?.querySelector("span");
          const btn = box?.querySelector("button");
          return {
            msgContrast: msg ? contrastRatio(msg) : null,
            btnVisible: isElVisible(btn),
            btnContrast: btn ? contrastRatio(btn) : null,
          };
        }, MEASURE_HELPERS_SRC);

        assert.equal(metrics.btnVisible, true, `${theme} refresh banner: Retry not visible`);
        assert.ok(
          metrics.msgContrast && metrics.msgContrast.ratio >= 4.5,
          `${theme} refresh banner: message contrast ${metrics.msgContrast?.ratio?.toFixed(2)} < 4.5 (${JSON.stringify(metrics.msgContrast)})`,
        );
        assert.ok(
          metrics.btnContrast && metrics.btnContrast.ratio >= 4.5,
          `${theme} refresh banner: Retry contrast ${metrics.btnContrast?.ratio?.toFixed(2)} < 4.5 (${JSON.stringify(metrics.btnContrast)})`,
        );

        await page.getByTestId("pv-refresh-error").getByRole("button", { name: "Retry" }).click();
        await page.getByTestId("pv-refresh-error").waitFor({ state: "hidden", timeout: 20_000 });
        assert.equal(calls, 3);
        await context.close();
      }
    }
  });
});

test("Map becomes interactive again after drawer closes, resizes, or switches view, and stays inert across data refresh", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDistWithWebp }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`;
    let payload = makeDemoPromisesPayload();
    let fetchCount = 0;

    const getMapInert = (page) =>
      page.evaluate(() => {
        const sc = document.querySelector(".pv-map-scroll");
        return sc
          ? { found: true, inert: Boolean(sc.inert), attr: sc.hasAttribute("inert") }
          : { found: false, inert: false, attr: false };
      });

    const waitForInert = (page, expected, label) =>
      page.waitForFunction(
        (exp) => {
          const sc = document.querySelector(".pv-map-scroll");
          return Boolean(sc) && Boolean(sc.inert) === exp && sc.hasAttribute("inert") === exp;
        },
        expected,
        { timeout: 10_000 },
      ).catch(async () => {
        const state = await getMapInert(page);
        assert.fail(`${label}: expected .pv-map-scroll inert=${expected}, got ${JSON.stringify(state)}`);
      });

    const clickMapPartToOpen = async (page, partId, expectedTitle, label) => {
      const state = await getMapInert(page);
      assert.equal(state.found, true, `${label}: .pv-map-scroll missing`);
      assert.equal(state.inert, false, `${label}: .pv-map-scroll is still inert`);
      assert.equal(state.attr, false, `${label}: .pv-map-scroll still has inert attribute`);
      const btn = page.getByTestId(`pv-map-part-${partId}`);
      await btn.scrollIntoViewIfNeeded();
      await btn.click();
      const drawer = page.getByTestId("pv-map-drawer");
      await drawer.waitFor({ state: "visible", timeout: 10_000 });
      assert.match(await page.locator("#pv-map-detail-heading").innerText(), new RegExp(expectedTitle));
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-detail-close");
      await waitForInert(page, true, `${label} (after reopening ${partId})`);
    };

    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 900, height: 900 }, colorScheme: "dark" },
      initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
      routeHandlers: makeRoutes((r) => {
        fetchCount += 1;
        return r.fulfill({ json: payload });
      }),
      url,
    });

    await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
    const drawer = page.getByTestId("pv-map-drawer");
    const backdrop = page.getByTestId("pv-map-backdrop");

    // Open drawer at 900px and confirm the covered map is inert.
    assert.deepEqual(await getMapInert(page), { found: true, inert: false, attr: false });
    await page.getByTestId("pv-map-part-timeline").click();
    await drawer.waitFor({ state: "visible" });
    await backdrop.waitFor({ state: "visible" });
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-detail-close");
    await waitForInert(page, true, "initial open at 900px");

    // Data refresh while drawer is open leaves the map inert and focus where it was.
    const countBeforeRefresh = fetchCount;
    await page.evaluate(() => {
      window.__prevFocusedEl = document.activeElement;
    });
    const refreshed = makeDemoPromisesPayload();
    refreshed.promises[0].updatedAt = "2026-12-24T21:00:00Z";
    refreshed.promises[0].parts = refreshed.promises[0].parts.map((p) =>
      p.id === "timeline"
        ? { ...p, pieces: [...p.pieces, { id: "timeline-p-refresh", text: "Refreshed piece check", done: false }] }
        : p,
    );
    payload = refreshed;
    await page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));
    await drawer.getByText("Refreshed piece check").waitFor({ state: "visible", timeout: 10_000 });
    assert.ok(fetchCount > countBeforeRefresh, "Expected a new timeline-promises fetch on refresh");
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await waitForInert(page, true, "after data refresh while open");
    const focusAfterRefresh = await page.evaluate(() => ({
      sameNode: document.activeElement === window.__prevFocusedEl,
      testId: document.activeElement?.getAttribute("data-testid") ?? null,
    }));
    assert.equal(focusAfterRefresh.sameNode, true, `Focus element changed on refresh: ${JSON.stringify(focusAfterRefresh)}`);
    assert.equal(focusAfterRefresh.testId, "pv-detail-close", "Focus left close button on refresh");

    // Case 1: close with Escape -> map not inert, real mouse click opens a map part.
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "hidden" });
    await waitForInert(page, false, "after Escape");
    await clickMapPartToOpen(page, "wireframe", "Wireframe", "after Escape");

    // Case 2: close by clicking the backdrop -> map not inert, real mouse click opens a map part.
    const bdPoint = await page.evaluate(() => {
      const bd = document.querySelector(".pv-map-backdrop");
      const d = document.querySelector(".pv-map-drawer");
      if (!bd || !d) return null;
      const bdRect = bd.getBoundingClientRect();
      const dRect = d.getBoundingClientRect();
      const x = Math.round(bdRect.left + Math.min(24, Math.max(4, (dRect.left - bdRect.left) / 2)));
      const y = Math.round(bdRect.top + 40);
      const hit = document.elementFromPoint(x, y);
      return { x, y, hitsBackdrop: hit === bd };
    });
    assert.ok(bdPoint && bdPoint.hitsBackdrop, `Expected clickable backdrop point, got ${JSON.stringify(bdPoint)}`);
    await page.mouse.click(bdPoint.x, bdPoint.y);
    await drawer.waitFor({ state: "hidden" });
    await waitForInert(page, false, "after backdrop click");
    await clickMapPartToOpen(page, "home", "Home", "after backdrop click");

    // Case 3: resize to 1500px with drawer open, back to 900px (inert again), then close -> map not inert, click opens a part.
    await page.setViewportSize({ width: 1500, height: 900 });
    await waitForInert(page, false, "resized to 1500px with drawer open");
    assert.equal(await drawer.isVisible(), true, "Drawer should remain open at 1500px");
    await page.setViewportSize({ width: 900, height: 900 });
    await waitForInert(page, true, "resized back to 900px with drawer open");
    assert.equal(await drawer.isVisible(), true, "Drawer should remain open back at 900px");
    await page.getByTestId("pv-detail-close").click();
    await drawer.waitFor({ state: "hidden" });
    await waitForInert(page, false, "after resize cycle and close");
    await clickMapPartToOpen(page, "decide", "Decide", "after resize cycle and close");

    // Case 4: switch to Donut and back to Map -> map not inert, real mouse click opens a map part.
    await openOtherAndSelect(page, "donut");
    await page.getByTestId("pv-donut-view").waitFor({ state: "visible" });
    await openOtherAndSelect(page, "map");
    await page.getByTestId("pv-map-view").waitFor({ state: "visible" });
    await waitForInert(page, false, "after switching to Donut and back to Map");
    assert.equal(await drawer.count(), 0, "Expected Map drawer to be closed after switching to Donut and back to Map");
    await clickMapPartToOpen(page, "blueprint", "Blueprint", "after switching to Donut and back to Map");

    await context.close();
  });
});

const waitForSettle = (page) =>
  page.evaluate(
    () => new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(r)), 220)),
  );

const inspectMapAndConnectors = (page) =>
  page.evaluate(() => {
    const sc = document.querySelector(".pv-map-scroll");
    const canvas = document.querySelector(".pv-map-canvas");
    const svg = document.querySelector(".pv-map-lines");
    const promiseCard = document.querySelector("[data-pv-promise-card]");
    if (!sc || !canvas || !svg || !promiseCard) {
      return { error: "missing map elements" };
    }
    const cRect = canvas.getBoundingClientRect();
    const sRect = svg.getBoundingClientRect();
    const scRect = sc.getBoundingClientRect();
    const rel = (el) => {
      const r = el.getBoundingClientRect();
      return {
        left: r.left - cRect.left,
        right: r.right - cRect.left,
        top: r.top - cRect.top,
        bottom: r.bottom - cRect.top,
        cy: r.top - cRect.top + r.height / 2,
      };
    };
    const parseOrthogonal = (d) => {
      const m = /^M\s+([-\d.]+)\s+([-\d.]+)\s+H\s+([-\d.]+)\s+V\s+([-\d.]+)\s+H\s+([-\d.]+)$/.exec(d.trim());
      if (!m) return null;
      return { x0: Number(m[1]), y0: Number(m[2]), midX: Number(m[3]), y1: Number(m[4]), x1: Number(m[5]) };
    };

    const pBox = rel(promiseCard);
    const expected = [];
    const groupSections = [...canvas.querySelectorAll(".pv-group-row")];
    for (const sec of groupSections) {
      const gEl = sec.querySelector("[data-pv-group-box]");
      if (!gEl) continue;
      const gid = gEl.getAttribute("data-pv-group-box") ?? "";
      const gBox = rel(gEl);
      expected.push({ label: `p->${gid}`, x0: pBox.right, y0: pBox.cy, x1: gBox.left, y1: gBox.cy });
      for (const ptEl of sec.querySelectorAll("[data-pv-part-card]")) {
        const pid = ptEl.getAttribute("data-pv-part-card") ?? "";
        const ptBox = rel(ptEl);
        expected.push({ label: `g:${gid}->${pid}`, x0: gBox.right, y0: gBox.cy, x1: ptBox.left, y1: ptBox.cy });
      }
    }

    const pathEls = [...svg.querySelectorAll("path")];
    const connectorMismatches = [];
    if (pathEls.length !== expected.length) {
      connectorMismatches.push(`path count ${pathEls.length} !== expected ${expected.length}`);
    } else {
      for (let i = 0; i < expected.length; i += 1) {
        const parsed = parseOrthogonal(pathEls[i].getAttribute("d") ?? "");
        const exp = expected[i];
        if (!parsed) {
          connectorMismatches.push(`${exp.label}: unparseable path d=${pathEls[i].getAttribute("d")}`);
          continue;
        }
        const dx0 = Math.abs(parsed.x0 - exp.x0);
        const dy0 = Math.abs(parsed.y0 - exp.y0);
        const dx1 = Math.abs(parsed.x1 - exp.x1);
        const dy1 = Math.abs(parsed.y1 - exp.y1);
        if (dx0 > 2 || dy0 > 2 || dx1 > 2 || dy1 > 2) {
          connectorMismatches.push(
            `${exp.label}: delta=(${dx0.toFixed(1)},${dy0.toFixed(1)})->(${dx1.toFixed(1)},${dy1.toFixed(1)})`,
          );
        }
      }
    }

    const partCards = [...canvas.querySelectorAll("[data-pv-part-card]")].map((el) => ({
      id: el.getAttribute("data-pv-part-card") ?? "",
      rect: el.getBoundingClientRect(),
    }));
    const overlaps = [];
    for (let i = 0; i < partCards.length; i += 1) {
      for (let j = i + 1; j < partCards.length; j += 1) {
        const a = partCards[i].rect;
        const b = partCards[j].rect;
        if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) {
          overlaps.push(`${partCards[i].id}<->${partCards[j].id}`);
        }
      }
    }

    const smallFonts = [];
    for (const sel of [".pv-eyebrow", ".pv-kpi-sub", ".pv-promise-card-detail", ".pv-group-title", ".pv-group-status", ".pv-part-name", ".pv-part-status"]) {
      for (const el of canvas.querySelectorAll(sel)) {
        const fs = parseFloat(getComputedStyle(el).fontSize);
        if (fs < 11) smallFonts.push(`${sel}:${fs}px`);
      }
    }

    const cutOff = partCards
      .filter(({ rect }) => rect.top < scRect.top - 1 || rect.bottom > scRect.bottom + 1 || rect.left < scRect.left - 1 || rect.right > scRect.right + 1)
      .map(({ id }) => id);

    return {
      client: [sc.clientWidth, sc.clientHeight],
      scroll: [sc.scrollWidth, sc.scrollHeight],
      overflowX: sc.scrollWidth - sc.clientWidth,
      overflowY: sc.scrollHeight - sc.clientHeight,
      svgAttr: [Number(svg.getAttribute("width") ?? 0), Number(svg.getAttribute("height") ?? 0)],
      svgOriginDelta: [Math.abs(sRect.left - cRect.left), Math.abs(sRect.top - cRect.top)],
      partsCount: partCards.length,
      pathCount: pathEls.length,
      connectorMismatches,
      overlaps,
      smallFonts,
      cutOff,
    };
  });

test("Map SVG shrinks on viewport shrink, connectors stay attached, and 15 parts fit or scroll cleanly at 1280x620", { skip, timeout: 120_000 }, async (t) => {
  const realPayload = loadRealUiPromisePayload();

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDistWithWebp }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`;

    // (a) + (c): Shrink from 2560x1300 to 1440x900 and from 1440x900 to 1100x700
    for (const seq of [
      { from: { width: 2560, height: 1300 }, to: { width: 1440, height: 900 } },
      { from: { width: 1440, height: 900 }, to: { width: 1100, height: 700 } },
    ]) {
      const { page, context } = await openPage({
        contextOptions: { viewport: seq.from, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: realPayload })),
        url,
      });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await waitForSettle(page);
      const before = await inspectMapAndConnectors(page);
      assert.equal(before.error, undefined, before.error);

      await page.setViewportSize(seq.to);
      await waitForSettle(page);
      const after = await inspectMapAndConnectors(page);
      assert.equal(after.error, undefined, after.error);

      const label = `${seq.from.width}x${seq.from.height} -> ${seq.to.width}x${seq.to.height}`;
      assert.ok(after.overflowX <= 1, `${label}: overflowX=${after.overflowX}px (scroll=${after.scroll[0]}, client=${after.client[0]}, svg=${after.svgAttr[0]})`);
      assert.ok(after.overflowY <= 1, `${label}: overflowY=${after.overflowY}px (scroll=${after.scroll[1]}, client=${after.client[1]}, svg=${after.svgAttr[1]})`);
      assert.ok(after.svgAttr[0] < before.svgAttr[0], `${label}: svg width did not shrink (${before.svgAttr[0]} -> ${after.svgAttr[0]})`);
      assert.ok(after.svgAttr[1] < before.svgAttr[1], `${label}: svg height did not shrink (${before.svgAttr[1]} -> ${after.svgAttr[1]})`);
      assert.ok(after.svgOriginDelta[0] <= 1 && after.svgOriginDelta[1] <= 1, `${label}: svg origin shifted ${JSON.stringify(after.svgOriginDelta)}`);
      assert.deepEqual(after.connectorMismatches, [], `${label}: connector mismatches: ${after.connectorMismatches.join("; ")}`);
      assert.deepEqual(after.overlaps, [], `${label}: overlapping part cards: ${after.overlaps.join(", ")}`);
      assert.deepEqual(after.cutOff, [], `${label}: cut off part cards: ${after.cutOff.join(", ")}`);
      await context.close();
    }

    // (b) Fresh 1280x620 with 15 parts (single promise): all 15 parts fit without scrolling or clipping
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1280, height: 620 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: realPayload })),
        url,
      });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await waitForSettle(page);
      const metrics = await inspectMapAndConnectors(page);
      assert.equal(metrics.error, undefined, metrics.error);
      assert.equal(metrics.partsCount, 15, `Expected 15 parts at 1280x620, got ${metrics.partsCount}`);
      assert.ok(metrics.overflowX <= 1, `1280x620: overflowX=${metrics.overflowX}px`);
      assert.ok(metrics.overflowY <= 1, `1280x620: overflowY=${metrics.overflowY}px (scroll=${metrics.scroll[1]}, client=${metrics.client[1]}, cutOff=${metrics.cutOff.join(",")})`);
      assert.deepEqual(metrics.cutOff, [], `1280x620: clipped parts: ${metrics.cutOff.join(", ")}`);
      assert.deepEqual(metrics.overlaps, [], `1280x620: overlapping parts: ${metrics.overlaps.join(", ")}`);
      assert.deepEqual(metrics.smallFonts, [], `1280x620: fonts below 11px: ${metrics.smallFonts.join(", ")}`);
      assert.deepEqual(metrics.connectorMismatches, [], `1280x620: connector mismatches: ${metrics.connectorMismatches.join("; ")}`);
      await context.close();
    }

    // (b2) Fresh 1280x620 with Other promises bar shown: if it must scroll, every row is reachable inside .pv-map-scroll
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1280, height: 620 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: makeDemoPromisesPayload() })),
        url,
      });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await waitForSettle(page);
      const count = await page.locator("[data-pv-part-card]").count();
      assert.equal(count, 15);
      const overflowX = await page.evaluate(() => {
        const sc = document.querySelector(".pv-map-scroll");
        return sc ? sc.scrollWidth - sc.clientWidth : 999;
      });
      assert.ok(overflowX <= 1, `1280x620 with Other promises: overflowX=${overflowX}px`);

      const unreachable = [];
      for (let i = 0; i < count; i += 1) {
        const card = page.locator("[data-pv-part-card]").nth(i);
        await card.scrollIntoViewIfNeeded();
        const ok = await card.evaluate((el) => {
          const sc = document.querySelector(".pv-map-scroll");
          if (!sc) return false;
          const sr = sc.getBoundingClientRect();
          const r = el.getBoundingClientRect();
          return r.top >= sr.top - 1 && r.bottom <= sr.bottom + 1 && r.left >= sr.left - 1 && r.right <= sr.right + 1;
        });
        if (!ok) unreachable.push(await card.getAttribute("data-pv-part-card"));
      }
      assert.deepEqual(unreachable, [], `1280x620 with Other promises: unreachable parts: ${unreachable.join(", ")}`);
      await context.close();
    }

    // (b3) Fresh 1280x620 with stale gitStatus ("Changes as of ... ET"): notice visible, no subbar overlap/clipping,
    // and fresh payload shows nothing extra.
    {
      const staleAsOf = "2026-12-25T06:20:00Z";
      const stalePayload = {
        ...realPayload,
        gitStatus: { stale: true, asOf: staleAsOf, reason: "stale" },
      };
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1280, height: 620 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: stalePayload })),
        url,
      });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByTestId("pv-changes-as-of").waitFor({ state: "visible", timeout: 10_000 });
      await waitForSettle(page);
      const text = await page.getByTestId("pv-changes-as-of").innerText();
      assert.equal(text.trim(), `Changes as of ${formatEasternTime(staleAsOf)}`);
      assert.equal(await page.getByTestId("pv-updated-at").count(), 0, "stale notice replaces Updated line");

      const subbarCheck = await page.evaluate(() => {
        const subbar = document.querySelector(".pv-subbar");
        const right = document.querySelector(".pv-subbar-right");
        const ask = document.querySelector(".pv-ask-btn");
        const notice = document.querySelector("[data-testid='pv-changes-as-of']");
        if (!subbar || !right || !ask || !notice) return { error: "missing subbar element" };
        const items = [...right.children].map((el) => ({
          cls: el.className,
          rect: el.getBoundingClientRect(),
          scrollW: el.scrollWidth,
          clientW: el.clientWidth,
        }));
        const overlaps = [];
        const overlap = (a, b) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
        const askRect = ask.getBoundingClientRect();
        const rightRect = right.getBoundingClientRect();
        const subRect = subbar.getBoundingClientRect();
        if (overlap(askRect, rightRect)) overlaps.push("ask<->right");
        for (let i = 0; i < items.length; i += 1) {
          for (let j = i + 1; j < items.length; j += 1) {
            if (overlap(items[i].rect, items[j].rect)) overlaps.push(`${items[i].cls}<->${items[j].cls}`);
          }
        }
        const nRect = notice.getBoundingClientRect();
        return {
          overlaps,
          subbarOverflowX: subbar.scrollWidth - subbar.clientWidth,
          noticeClipped: nRect.right > subRect.right + 1 || notice.scrollWidth > notice.clientWidth + 1,
          noticeFontPx: Number.parseFloat(getComputedStyle(notice).fontSize),
          noticeHeight: nRect.height,
        };
      });
      assert.equal(subbarCheck.error, undefined, subbarCheck.error);
      assert.deepEqual(subbarCheck.overlaps, [], `1280x620 subbar overlaps: ${subbarCheck.overlaps.join(", ")}`);
      assert.ok(subbarCheck.subbarOverflowX <= 1, `1280x620 subbar overflowX=${subbarCheck.subbarOverflowX}`);
      assert.equal(subbarCheck.noticeClipped, false, "1280x620 Changes as of notice must not clip or truncate");
      assert.ok(subbarCheck.noticeFontPx >= 11, `notice font size ${subbarCheck.noticeFontPx}px < 11px`);

      const metrics = await inspectMapAndConnectors(page);
      assert.equal(metrics.error, undefined, metrics.error);
      assert.ok(metrics.overflowX <= 1, `1280x620 stale: overflowX=${metrics.overflowX}px`);
      assert.ok(metrics.overflowY <= 1, `1280x620 stale: overflowY=${metrics.overflowY}px`);
      assert.deepEqual(metrics.cutOff, [], `1280x620 stale: cutOff=${metrics.cutOff.join(",")}`);
      assert.deepEqual(metrics.overlaps, [], `1280x620 stale: overlaps=${metrics.overlaps.join(",")}`);

      if (process.env.VS_TEST_SAVE_FRESHNESS_SHOT) {
        fs.mkdirSync(path.dirname(process.env.VS_TEST_SAVE_FRESHNESS_SHOT), { recursive: true });
        await page.screenshot({ path: process.env.VS_TEST_SAVE_FRESHNESS_SHOT, fullPage: false });
      }
      await context.close();
    }

    // (b4) Fresh payload shows nothing extra in .pv-subbar-right.
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1280, height: 620 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: realPayload })),
        url,
      });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await waitForSettle(page);
      assert.equal(await page.getByTestId("pv-changes-as-of").count(), 0, "fresh payload must show no stale notice");
      assert.equal(await page.getByTestId("pv-updated-at").isVisible(), true);
      await context.close();
    }
  });
});

function makeLivePromisesPayload({ working = true, workingUnavailable = false, extraLastChange = true, extraPieces = 24 } = {}) {
  const base = loadRealUiPromisePayload();
  const promise = base.promises[0];
  return {
    ...(workingUnavailable ? { workingUnavailable: true } : {}),
    promises: [
      {
        ...promise,
        parts: promise.parts.map((p) => {
          if (p.id === "timeline") {
            return {
              ...p,
              working: working
                ? [
                  { agentId: "ag-tl-1", title: "Timeline live builder" },
                  { agentId: "ag-tl-2", title: "Donut refresh helper" },
                ]
                : [],
              ...(extraLastChange ? {
                lastChange: {
                  at: "2026-12-24T15:30:00Z",
                  commit: "abcdef1234567890abcdef1234567890abcdef12",
                  title: "Merge hub-promise-live: show live workers and ticks (@vibesquad idea-3705)",
                },
              } : {}),
              pieces: [
                { id: "tl-merge", text: "Merged piece", done: true, evidence: { kind: "merge", commit: "abcdef1", at: "2026-12-24T15:30:00Z" } },
                { id: "tl-manual", text: "Manual piece", done: true, evidence: { kind: "manual", at: "2026-12-24T16:15:00Z" } },
                { id: "tl-legacy", text: "Legacy piece", done: true },
                { id: "tl-open", text: "Still open piece", done: false },
                ...Array.from({ length: extraPieces }, (_, i) => ({ id: `tl-pad-${i}`, text: `Extra piece ${i + 1}`, done: false })),
              ],
            };
          }
          if (p.id === "home") {
            return {
              ...p,
              working: working ? [{ agentId: "ag-home", title: "Home polish worker" }] : [],
            };
          }
          if (p.id === "decide") {
            return {
              ...p,
              working: [],
              lastChange: undefined,
            };
          }
          return { ...p, working: [] };
        }),
      },
    ],
  };
}

test("Live promise status: workers appear and clear on refresh, evidence/lastChange/freshness/failure, drawer survives refresh, and 1280x620 fit with workers", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDistWithWebp }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`;
    const measureLayoutBoxes = (page) => page.evaluate(() => {
      const rect = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: r.top, left: r.left, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
      };
      return {
        subbar: rect(".pv-subbar"),
        mapView: rect("[data-testid='pv-map-view']"),
        mapPart: rect("[data-testid='pv-map-part-timeline']"),
        drawer: rect("[data-testid='pv-map-drawer']"),
        donutView: rect("[data-testid='pv-donut-view']"),
      };
    });
    const checkNoticeNoOverlap = async (page, label, { checkRetryClickable = true } = {}) => {
      const res = await page.evaluate(() => {
        const notice = document.querySelector("[data-testid='pv-refresh-error']");
        if (!notice) return { error: "notice not found" };
        const nRect = notice.getBoundingClientRect();
        const win = document.querySelector(".pv-win");
        const winIsFixed = Boolean(win && getComputedStyle(win).position === "fixed");
        const visibleRect = (el) => {
          if (!el) return null;
          const cs = getComputedStyle(el);
          if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return null;
          let { left, top, right, bottom } = el.getBoundingClientRect();
          let cur = el;
          while (cur && cur.parentElement && cur.parentElement !== document.documentElement) {
            if (getComputedStyle(cur).position === "fixed") break;
            const p = cur.parentElement;
            const pcs = getComputedStyle(p);
            if (pcs.display === "none" || pcs.visibility === "hidden" || Number(pcs.opacity) === 0) return null;
            const clipX = /^(hidden|auto|scroll|clip)$/.test(pcs.overflowX);
            const clipY = /^(hidden|auto|scroll|clip)$/.test(pcs.overflowY);
            if (clipX || clipY) {
              const pr = p.getBoundingClientRect();
              if (clipX) {
                left = Math.max(left, pr.left);
                right = Math.min(right, pr.right);
              }
              if (clipY) {
                top = Math.max(top, pr.top);
                bottom = Math.min(bottom, pr.bottom);
              }
              if (right - left <= 0.5 || bottom - top <= 0.5) return null;
            }
            cur = p;
          }
          return right - left > 0.5 && bottom - top > 0.5 ? { left, top, right, bottom } : null;
        };
        const intersects = (a, b) =>
          a.left < b.right - 0.5 &&
          a.right > b.left + 0.5 &&
          a.top < b.bottom - 0.5 &&
          a.bottom > b.top + 0.5;
        const retry = notice.querySelector("button");
        const retryRect = retry ? retry.getBoundingClientRect() : null;
        const controls = Array.from(
          document.querySelectorAll("button, a[href], [role='button'], [data-testid^='pv-map-part-'], [data-testid^='pv-donut-label-']"),
        );
        const hits = [];
        for (const el of controls) {
          if (notice.contains(el) || el.contains(notice)) continue;
          if (winIsFixed && win && !win.contains(el)) continue;
          const r = visibleRect(el);
          if (!r) continue;
          if (intersects(nRect, r)) {
            const id = el.getAttribute("data-testid") || el.getAttribute("aria-label") || (el.textContent || "").trim().slice(0, 40) || el.tagName;
            hits.push(`${el.tagName.toLowerCase()}[${id}]`);
          }
        }
        const subbar = document.querySelector(".pv-subbar");
        const subbarRect = subbar ? subbar.getBoundingClientRect() : null;
        const winRect = win ? win.getBoundingClientRect() : null;
        const docOverflowX = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        const subbarOverflowX = subbar ? subbar.scrollWidth - subbar.clientWidth : 0;
        const retryClickable = retry && retryRect
          ? (() => {
              const top = document.elementFromPoint(retryRect.left + retryRect.width / 2, retryRect.top + retryRect.height / 2);
              return Boolean(top && (top === retry || retry.contains(top)));
            })()
          : false;
        const retryClipped = retryRect ? (retryRect.right > nRect.right + 1 || retryRect.left < nRect.left - 1) : true;
        const noticeClipped = winRect ? (nRect.left < winRect.left - 1 || nRect.right > winRect.right + 1 || nRect.top < winRect.top - 1 || nRect.bottom > winRect.bottom + 1) : false;
        const subbarClipped = subbarRect && subbar.contains(notice) ? (nRect.right > subbarRect.right + 1 || nRect.bottom > subbarRect.bottom + 1) : false;
        return {
          noticeVisible: Boolean(visibleRect(notice)),
          hits,
          retryClickable,
          retryClipped,
          noticeClipped,
          subbarClipped,
          docOverflowX,
          subbarOverflowX,
        };
      });
      assert.equal(res.error, undefined, `${label}: ${res.error}`);
      assert.equal(res.noticeVisible, true, `${label}: refresh notice not visible`);
      assert.deepEqual(res.hits, [], `${label}: refresh notice overlaps visible controls: ${res.hits.join(", ")}`);
      if (checkRetryClickable) {
        assert.equal(res.retryClickable, true, `${label}: Retry button is not clickable at its center`);
      }
      assert.equal(res.retryClipped, false, `${label}: Retry button is clipped inside notice`);
      assert.equal(res.noticeClipped, false, `${label}: refresh notice is clipped by window`);
      assert.equal(res.subbarClipped, false, `${label}: refresh notice is clipped by subbar`);
      assert.ok(res.docOverflowX <= 1, `${label}: doc horizontal overflow ${res.docOverflowX}px`);
      assert.ok(res.subbarOverflowX <= 1, `${label}: subbar horizontal overflow ${res.subbarOverflowX}px`);
    };

    // 1. Live refresh cycle on Map & Donut: workers -> cleared -> unavailable -> failed refresh
    {
      let mode = "working";
      let calls = 0;
      const inFlight = { current: 0, max: 0 };
      let holdNext = false;
      let releaseHold = null;

      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes(async (r) => {
          calls += 1;
          inFlight.current += 1;
          inFlight.max = Math.max(inFlight.max, inFlight.current);
          try {
            if (holdNext) {
              holdNext = false;
              await new Promise((resolve) => { releaseHold = resolve; });
            }
            if (mode === "fail") {
              return await r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) });
            }
            if (mode === "cleared") return await r.fulfill({ json: makeLivePromisesPayload({ working: false }) });
            if (mode === "unavailable") return await r.fulfill({ json: makeLivePromisesPayload({ working: false, workingUnavailable: true }) });
            if (mode === "no-last-change") return await r.fulfill({ json: makeLivePromisesPayload({ working: false, extraLastChange: false }) });
            return await r.fulfill({ json: makeLivePromisesPayload({ working: true }) });
          } finally {
            inFlight.current -= 1;
          }
        }),
        url,
      });

      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByTestId("pv-updated-at").waitFor({ state: "visible" });
      const firstUpdated = await page.getByTestId("pv-updated-at").innerText();
      const firstUpdatedTitle = await page.getByTestId("pv-updated-at").getAttribute("title");
      assert.match(firstUpdated, /^Updated (?:[A-Z][a-z]{2} \d{1,2}, )?\d{1,2}:\d{2} [AP]M ET$/);
      assert.match(firstUpdatedTitle ?? "", /^Updated \d{1,2}:\d{2}:\d{2} [AP]M ET$/);

      // Working sprite visible at a glance on Map for both working parts
      assert.equal(await page.getByTestId("pv-map-worker-timeline").count(), 1);
      assert.equal(await page.getByTestId("pv-map-worker-home").count(), 1);
      assert.equal(await page.getByTestId("pv-map-part-timeline").getAttribute("data-working"), "true");

      // Open drawer on Timeline and verify workers list, last change (stripped), and evidence wording
      await page.getByTestId("pv-map-part-timeline").click();
      const drawer = page.getByTestId("pv-map-drawer");
      await drawer.waitFor({ state: "visible" });
      const workingText = await page.getByTestId("pv-detail-working").innerText();
      assert.match(workingText, /Timeline live builder/);
      assert.match(workingText, /Donut refresh helper/);

      const lcText = await page.getByTestId("pv-detail-last-change").innerText();
      assert.match(lcText, /Last changed .*ET/);
      assert.match(lcText, /show live workers and ticks/);
      assert.doesNotMatch(lcText, /Merge hub-promise-live:/);
      assert.doesNotMatch(lcText, /@vibesquad|idea-3705/);

      assert.match(await page.getByTestId("pv-piece-evidence-tl-merge").innerText(), /^Finished .*ET$/);
      assert.match(await page.getByTestId("pv-piece-evidence-tl-manual").innerText(), /^Marked done by hand .*ET$/);
      assert.equal(await page.getByTestId("pv-piece-evidence-tl-legacy").innerText(), "Marked done, no record of when");

      // At 1440x900 working, last change, and pieces sit ABOVE the visible screenshot.
      const order1440 = await page.evaluate(() => {
        const w = document.querySelector("[data-testid='pv-detail-working']")?.getBoundingClientRect();
        const lc = document.querySelector("[data-testid='pv-detail-last-change']")?.getBoundingClientRect();
        const pl = document.querySelector(".pv-piece-list")?.getBoundingClientRect();
        const media = document.querySelector(".pv-map-drawer .pv-detail-media")?.getBoundingClientRect();
        return {
          workingTop: w?.top ?? -1,
          lcTop: lc?.top ?? -1,
          piecesBottom: pl?.bottom ?? -1,
          mediaTop: media?.top ?? -1,
          mediaHeight: media?.height ?? 0,
        };
      });
      assert.ok(order1440.mediaHeight > 40, `Expected screenshot visible at 1440x900, got height=${order1440.mediaHeight}`);
      assert.ok(order1440.workingTop < order1440.lcTop, "working must sit above last change");
      assert.ok(order1440.lcTop < order1440.piecesBottom, "last change must sit above pieces");
      assert.ok(order1440.piecesBottom <= order1440.mediaTop + 1, `pieces (${order1440.piecesBottom}) must sit above screenshot (${order1440.mediaTop})`);

      // Scroll the drawer partway down and keep focus on close button
      await drawer.evaluate((el) => { el.scrollTop = Math.min(180, Math.max(0, el.scrollHeight - el.clientHeight)); });
      const savedScrollTop = await drawer.evaluate((el) => el.scrollTop);
      assert.ok(savedScrollTop >= 120, `Expected scrollable drawer, got scrollTop=${savedScrollTop}`);
      const beforeWorkingH = await page.getByTestId("pv-detail-working").evaluate((el) => el.getBoundingClientRect().height);
      await page.getByTestId("pv-detail-close").focus();

      // Trigger immediate refresh on visibilitychange after >1s so "Updated <time> ET" advances
      await page.waitForTimeout(1150);
      mode = "cleared";
      const prevCalls = calls;
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.waitForFunction((n) => n, prevCalls);
      await page.getByTestId("pv-detail-working-none").waitFor({ state: "visible", timeout: 10_000 });
      assert.ok(calls > prevCalls, "visibilitychange to visible must refresh right away");

      const secondUpdated = await page.getByTestId("pv-updated-at").innerText();
      const secondUpdatedTitle = await page.getByTestId("pv-updated-at").getAttribute("title");
      assert.match(secondUpdated, /^Updated (?:[A-Z][a-z]{2} \d{1,2}, )?\d{1,2}:\d{2} [AP]M ET$/);
      assert.match(secondUpdatedTitle ?? "", /^Updated \d{1,2}:\d{2}:\d{2} [AP]M ET$/);
      assert.notEqual(secondUpdatedTitle, firstUpdatedTitle, "Updated hover time (with seconds) must change on successful refresh");
      assert.equal(await page.getByTestId("pv-map-worker-timeline").count(), 0);
      assert.match(await page.getByTestId("pv-detail-working-none").innerText(), /Nobody working right now/);

      // Open drawer, focus, and scrollTop must survive the refresh
      assert.equal(await drawer.isVisible(), true, "drawer must stay open across refresh");
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
        "pv-detail-close",
        "focus must survive refresh",
      );
      const afterScrollTop = await drawer.evaluate((el) => el.scrollTop);
      const afterWorkingH = await page.getByTestId("pv-detail-working-none").evaluate((el) => el.getBoundingClientRect().height);
      const expectedShift = afterWorkingH - beforeWorkingH;
      // Working sits above the scroll anchor now; browser scroll anchoring adjusts scrollTop by the height delta so visible text stays put.
      assert.ok(afterScrollTop > 0, `scrollTop unexpectedly reset to ${afterScrollTop}`);
      assert.ok(
        Math.abs((afterScrollTop - savedScrollTop) - expectedShift) <= 4,
        `scrollTop shifted unexpectedly across refresh (${savedScrollTop} -> ${afterScrollTop}, working delta ${expectedShift})`,
      );

      // Verify "no overlapping requests": hold one request and trigger visibilitychange again
      holdNext = true;
      mode = "unavailable";
      const beforeHoldCalls = calls;
      await page.evaluate(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.waitForFunction(() => true);
      await page.waitForTimeout(80);
      await page.evaluate(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.waitForTimeout(80);
      assert.equal(calls, beforeHoldCalls + 1, "overlapping refresh request must not start while one is in flight");
      assert.equal(inFlight.max, 1, `expected max 1 concurrent request, got ${inFlight.max}`);
      releaseHold?.();

      // Working unavailable looks clearly different from nobody working
      await page.getByTestId("pv-workers-unavailable").waitFor({ state: "visible", timeout: 10_000 });
      await page.getByTestId("pv-detail-working-unavailable").waitFor({ state: "visible" });
      assert.match(await page.getByTestId("pv-detail-working-unavailable").innerText(), /Could not load who is working/);
      assert.equal(await page.getByTestId("pv-detail-working-none").count(), 0);

      // Failed refresh shows stale banner while keeping older data visible and NOT shifting Map or drawer down
      const beforeFailY = await measureLayoutBoxes(page);
      mode = "fail";
      await page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
      await page.getByTestId("pv-refresh-error").waitFor({ state: "visible", timeout: 10_000 });
      assert.match(await page.getByTestId("pv-refresh-error").innerText(), /Could not load fresh data — showing older data/);
      assert.equal(await page.getByTestId("pv-refresh-error").getAttribute("data-stale"), "true");
      assert.match(await page.getByTestId("pv-refresh-error").getAttribute("title") ?? "", /Could not load fresh data — showing older data/);
      assert.equal(await page.getByTestId("pv-updated-at").count(), 0);
      assert.equal(await drawer.isVisible(), true);
      const afterFailY = await measureLayoutBoxes(page);
      assert.ok(Math.abs(afterFailY.subbar.height - beforeFailY.subbar.height) < 1, `1440x900: failed refresh changed subbar height (${beforeFailY.subbar.height} -> ${afterFailY.subbar.height})`);
      assert.ok(Math.abs(afterFailY.mapPart.top - beforeFailY.mapPart.top) < 1, `failed refresh shifted Map part (${beforeFailY.mapPart.top} -> ${afterFailY.mapPart.top})`);
      assert.ok(Math.abs(afterFailY.drawer.top - beforeFailY.drawer.top) < 1, `failed refresh shifted drawer (${beforeFailY.drawer.top} -> ${afterFailY.drawer.top})`);
      await checkNoticeNoOverlap(page, "1440x900 dark Map drawer open");

      // Last change line is omitted when there is none
      mode = "no-last-change";
      await page.getByTestId("pv-refresh-error").getByRole("button", { name: "Retry" }).click();
      await page.getByTestId("pv-refresh-error").waitFor({ state: "hidden", timeout: 10_000 });
      assert.equal(await page.getByTestId("pv-detail-last-change").count(), 0);

      // Donut shows working dot and evidence/lastChange too
      mode = "working";
      await page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
      await page.getByTestId("pv-map-worker-timeline").waitFor({ state: "visible", timeout: 10_000 });
      await openOtherAndSelect(page, "donut");
      await page.getByTestId("pv-donut-view").waitFor({ state: "visible" });
      assert.equal(await page.getByTestId("pv-donut-label-timeline").getAttribute("data-working"), "true");
      await page.getByTestId("pv-donut-label-timeline").click();
      assert.match(await page.getByTestId("pv-detail-working").innerText(), /Timeline live builder/);
      assert.match(await page.getByTestId("pv-detail-last-change").innerText(), /show live workers and ticks/);
      assert.match(await page.getByTestId("pv-piece-evidence-tl-merge").innerText(), /^Finished .*ET$/);

      await context.close();
    }

    // 2. 1280x620 Map fit with agents working on multiple parts (zero added height, all 15 parts fit)
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1280, height: 620 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: makeLivePromisesPayload({ working: true, extraPieces: 2 }) })),
        url,
      });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await waitForSettle(page);
      const metrics = await inspectMapAndConnectors(page);
      assert.equal(metrics.error, undefined, metrics.error);
      assert.equal(metrics.partsCount, 15);
      assert.ok(metrics.overflowX <= 1, `1280x620 working: overflowX=${metrics.overflowX}px`);
      assert.ok(metrics.overflowY <= 1, `1280x620 working: overflowY=${metrics.overflowY}px`);
      assert.deepEqual(metrics.cutOff, [], `1280x620 working: clipped parts: ${metrics.cutOff.join(", ")}`);
      assert.deepEqual(metrics.overlaps, [], `1280x620 working: overlapping parts: ${metrics.overlaps.join(", ")}`);
      assert.deepEqual(metrics.smallFonts, [], `1280x620 working: fonts below 11px: ${metrics.smallFonts.join(", ")}`);
      await context.close();
    }

    // 3. 1280x620 Map drawer & Donut (short-window layout, scroll cue, failed refresh no-shift, light & dark)
    for (const scheme of ["dark", "light"]) {
      let failRefresh = false;
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1280, height: 620 }, colorScheme: scheme },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) =>
          failRefresh
            ? r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) })
            : r.fulfill({ json: makeLivePromisesPayload({ working: true, extraPieces: 0 }) }),
        ),
        url,
      });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await waitForSettle(page);
      await page.getByTestId("pv-map-part-timeline").click();
      const drawer = page.getByTestId("pv-map-drawer");
      await drawer.waitFor({ state: "visible" });
      await waitForSettle(page);

      const mapDrawerCheck = await page.evaluate(() => {
        const d = document.querySelector("[data-testid='pv-map-drawer']").getBoundingClientRect();
        const media = document.querySelector(".pv-map-drawer .pv-detail-media");
        const mediaDisplay = media ? getComputedStyle(media).display : "none";
        const w = document.querySelector("[data-testid='pv-detail-working']")?.getBoundingClientRect();
        const lc = document.querySelector("[data-testid='pv-detail-last-change']")?.getBoundingClientRect();
        const pl = document.querySelector(".pv-map-drawer .pv-piece-list")?.getBoundingClientRect();
        const ev = document.querySelector("[data-testid='pv-piece-evidence-tl-legacy']")?.textContent?.trim();
        return {
          vh: innerHeight,
          drawerTop: d.top,
          drawerBottom: d.bottom,
          mediaDisplay,
          working: w ? { top: w.top, bottom: w.bottom } : null,
          lc: lc ? { top: lc.top, bottom: lc.bottom } : null,
          pieces: pl ? { top: pl.top, bottom: pl.bottom } : null,
          ev,
        };
      });
      assert.equal(mapDrawerCheck.mediaDisplay, "none", `1280x620 ${scheme}: drawer screenshot must hide on short windows`);
      assert.equal(mapDrawerCheck.ev, "Marked done, no record of when");
      assert.ok(mapDrawerCheck.working && mapDrawerCheck.working.top >= mapDrawerCheck.drawerTop && mapDrawerCheck.working.bottom <= mapDrawerCheck.drawerBottom, `1280x620 ${scheme}: working must be visible inside drawer`);
      assert.ok(mapDrawerCheck.lc && mapDrawerCheck.lc.top >= mapDrawerCheck.drawerTop && mapDrawerCheck.lc.bottom <= mapDrawerCheck.drawerBottom, `1280x620 ${scheme}: last change must be visible inside drawer`);
      assert.ok(mapDrawerCheck.pieces && mapDrawerCheck.pieces.top >= mapDrawerCheck.drawerTop && mapDrawerCheck.pieces.bottom <= mapDrawerCheck.drawerBottom, `1280x620 ${scheme}: piece list must be visible inside drawer`);
      assert.ok(mapDrawerCheck.pieces.bottom <= mapDrawerCheck.vh, `1280x620 ${scheme}: piece list must be inside viewport`);

      // Verify failed refresh does NOT move Map, drawer, or subbar, and overlaps NO controls at 1280x620
      const beforeFail = await measureLayoutBoxes(page);
      failRefresh = true;
      await page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
      await page.getByTestId("pv-refresh-error").waitFor({ state: "visible", timeout: 10_000 });
      const afterFail = await measureLayoutBoxes(page);
      assert.ok(Math.abs(afterFail.subbar.height - beforeFail.subbar.height) < 1, `1280x620 ${scheme}: failed refresh changed subbar height (${beforeFail.subbar.height} -> ${afterFail.subbar.height})`);
      assert.ok(Math.abs(afterFail.mapView.top - beforeFail.mapView.top) < 1 && Math.abs(afterFail.mapView.height - beforeFail.mapView.height) < 1, `1280x620 ${scheme}: failed refresh shifted Map box (${JSON.stringify(beforeFail.mapView)} -> ${JSON.stringify(afterFail.mapView)})`);
      assert.ok(Math.abs(afterFail.mapPart.top - beforeFail.mapPart.top) < 1, `1280x620 ${scheme}: failed refresh shifted Map (${beforeFail.mapPart.top} -> ${afterFail.mapPart.top})`);
      assert.ok(Math.abs(afterFail.drawer.top - beforeFail.drawer.top) < 1, `1280x620 ${scheme}: failed refresh shifted drawer (${beforeFail.drawer.top} -> ${afterFail.drawer.top})`);
      await checkNoticeNoOverlap(page, `1280x620 ${scheme} Map drawer open`);
      if (scheme === "dark" && process.env.PV_REFRESH_SHOT_PATH) {
        await page.screenshot({ path: process.env.PV_REFRESH_SHOT_PATH });
      }

      // Close drawer while still failing: no overlap on Map with drawer closed
      await page.getByTestId("pv-detail-close").click();
      await drawer.waitFor({ state: "hidden" });
      await waitForSettle(page);
      await checkNoticeNoOverlap(page, `1280x620 ${scheme} Map drawer closed`);

      // Switch to Donut while still failing: no overlap on Donut
      await openOtherAndSelect(page, "donut");
      await page.getByTestId("pv-donut-view").waitFor({ state: "visible" });
      await waitForSettle(page);
      await checkNoticeNoOverlap(page, `1280x620 ${scheme} Donut`);
      failRefresh = false;

      // Re-open healthy Donut check (restores original assertions below)
      const donutCheck = await page.evaluate(() => {
        const col = document.querySelector(".pv-donut-detail-col");
        const colRect = col.getBoundingClientRect();
        const so = document.querySelector("[data-testid='pv-donut-still-open']")?.getBoundingClientRect();
        const detail = document.querySelector(".pv-donut-detail-col [data-testid='pv-detail']")?.getBoundingClientRect();
        const media = document.querySelector(".pv-donut-detail-col .pv-detail-media");
        const cue = document.querySelector("[data-testid='pv-donut-detail-more']");
        return {
          vh: innerHeight,
          colTop: colRect.top,
          colBottom: colRect.bottom,
          overflows: col.scrollHeight > col.clientHeight + 4,
          so: so ? { top: so.top, bottom: so.bottom } : null,
          detailTop: detail?.top ?? -1,
          mediaDisplay: media ? getComputedStyle(media).display : "none",
          cueVisible: Boolean(cue),
        };
      });
      assert.equal(donutCheck.mediaDisplay, "none", `1280x620 ${scheme}: donut screenshot must hide on short windows`);
      assert.ok(donutCheck.so && donutCheck.so.top >= donutCheck.colTop - 1 && donutCheck.so.top < donutCheck.vh, `1280x620 ${scheme}: Still open must start inside viewport (${JSON.stringify(donutCheck)})`);
      assert.ok(donutCheck.so.bottom <= donutCheck.colBottom + 1, `1280x620 ${scheme}: Still open must fit inside visible Donut column (${JSON.stringify(donutCheck)})`);
      assert.ok(donutCheck.so.top < donutCheck.detailTop, `1280x620 ${scheme}: Still open must appear above detail on short windows`);
      assert.equal(donutCheck.cueVisible, donutCheck.overflows, `1280x620 ${scheme}: scroll cue visibility must match overflow`);
      if (donutCheck.overflows) {
        await page.locator(".pv-donut-detail-col").evaluate((el) => { el.scrollTop = el.scrollHeight; });
        await page.waitForTimeout(100);
        assert.equal(await page.getByTestId("pv-donut-detail-more").count(), 0, "scroll cue must hide when scrolled to bottom");
      }

      await context.close();
    }

    // 4. 1280x620 Map drawer scroll cue appears when a part has many pieces and disappears at bottom
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1280, height: 620 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: makeLivePromisesPayload({ working: true, extraPieces: 16 }) })),
        url,
      });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await waitForSettle(page);
      await page.getByTestId("pv-map-part-timeline").click();
      const drawer = page.getByTestId("pv-map-drawer");
      await drawer.waitFor({ state: "visible" });
      await waitForSettle(page);
      const overflows = await drawer.evaluate((el) => el.scrollHeight > el.clientHeight + 4);
      assert.equal(overflows, true, "expected drawer with 20 pieces to overflow at 1280x620");
      assert.equal(await page.getByTestId("pv-map-drawer-more").count(), 1, "scroll cue must show when drawer continues below");
      await drawer.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await page.waitForTimeout(100);
      assert.equal(await page.getByTestId("pv-map-drawer-more").count(), 0, "scroll cue must hide at bottom of drawer");
      await context.close();
    }

    // 5. Phone width (390x844) failed refresh: no shift, no overlap in Map (drawer open/closed) and Donut, light & dark
    for (const scheme of ["dark", "light"]) {
      let failRefresh = false;
      const phoneInit = makeInitScript(`
        localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");
        Object.defineProperty(window, "innerWidth", { get: () => 1200, configurable: true });
      `);
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 390, height: 844 }, colorScheme: scheme },
        initScript: phoneInit,
        routeHandlers: makeRoutes((r) =>
          failRefresh
            ? r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) })
            : r.fulfill({ json: makeLivePromisesPayload({ working: true, extraPieces: 0 }) }),
        ),
        url,
      });
      await page.addStyleTag({ content: ".pv-win { position: fixed !important; inset: 0 !important; z-index: 9999 !important; height: 100vh !important; }" });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await waitForSettle(page);

      const phoneBefore = await measureLayoutBoxes(page);
      failRefresh = true;
      await page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
      await page.getByTestId("pv-refresh-error").waitFor({ state: "visible", timeout: 10_000 });
      const phoneAfter = await measureLayoutBoxes(page);
      assert.ok(Math.abs(phoneAfter.subbar.height - phoneBefore.subbar.height) < 1, `phone ${scheme}: failed refresh changed subbar height (${phoneBefore.subbar.height} -> ${phoneAfter.subbar.height})`);
      assert.ok(Math.abs(phoneAfter.mapView.top - phoneBefore.mapView.top) < 1 && Math.abs(phoneAfter.mapView.height - phoneBefore.mapView.height) < 1, `phone ${scheme}: failed refresh shifted Map box (${JSON.stringify(phoneBefore.mapView)} -> ${JSON.stringify(phoneAfter.mapView)})`);
      await checkNoticeNoOverlap(page, `phone 390x844 ${scheme} Map drawer closed`);

      // Open drawer while failing (on phone the modal backdrop covers the subbar behind the sheet, so check geometry/no control intersection)
      await page.getByTestId("pv-map-part-timeline").click();
      await page.getByTestId("pv-map-drawer").waitFor({ state: "visible" });
      await waitForSettle(page);
      await checkNoticeNoOverlap(page, `phone 390x844 ${scheme} Map drawer open`, { checkRetryClickable: false });
      await page.getByTestId("pv-detail-close").click();
      await page.getByTestId("pv-map-drawer").waitFor({ state: "hidden" });

      // Switch to Donut while failing
      await openOtherAndSelect(page, "donut");
      await page.getByTestId("pv-donut-view").waitFor({ state: "visible" });
      await waitForSettle(page);
      await checkNoticeNoOverlap(page, `phone 390x844 ${scheme} Donut`);
      await context.close();
    }
  });
});

test("Long Donut labels stay inside the ring stage and clear of the details pane", { skip, timeout: 120_000 }, async (t) => {
  const { promises: [source] } = makeDemoPromisesPayload();
  const titles = ["Updates are easy to ship and get", "Keeps going without interruption", "Phones and PCs stay paired"];
  const parts = source.parts.slice(0, titles.length).map((part, index) => ({ ...part, title: titles[index] }));
  const payload = { promises: [{ ...source, parts }] };

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDistWithWebp }, async ({ baseUrl, openPage }) => {
    for (const width of [1920, 1100, 640]) {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width, height: width === 1920 ? 1080 : 768 } },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: payload })),
        url: `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`,
      });

      const labels = page.locator(".pv-donut-label");
      await labels.first().waitFor();
      await page.evaluate(() => document.fonts.ready);
      const layout = await labels.evaluateAll((buttons) => {
        const stage = document.querySelector(".pv-donut-stage").getBoundingClientRect();
        const detail = document.querySelector(".pv-donut-detail-col").getBoundingClientRect();
        return {
          split: detail.left >= stage.right,
          labels: buttons.map((button) => {
            const rect = button.getBoundingClientRect();
            return {
              text: button.textContent.trim(),
              inside: rect.left >= stage.left && rect.right <= stage.right && rect.top >= stage.top && rect.bottom <= stage.bottom,
              clear: rect.right <= detail.left || rect.left >= detail.right || rect.bottom <= detail.top || rect.top >= detail.bottom,
              textFits: button.scrollWidth <= button.clientWidth && button.scrollHeight <= button.clientHeight,
            };
          }),
        };
      });
      assert.equal(layout.split, width !== 640, `${width}px layout`);
      assert.deepEqual(layout.labels, titles.map((text) => ({ text, inside: true, clear: true, textFits: true })), `${width}px label bounds`);
      for (const part of [parts[2], parts[0]]) {
        const button = page.getByTestId(`pv-donut-label-${part.id}`);
        await button.click();
        assert.equal(await button.getAttribute("aria-pressed"), "true");
      }
      await context.close();
    }
  });
});

test("Donut preview at 2000x1070 with chat open fills right column without cropping, and opens/closes lightbox by click and keyboard in Donut and Map", { skip, timeout: 120_000 }, async (t) => {
  const realPayload = loadRealUiPromisePayload();

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDistWithWebp }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=vibesquad&agent=station%3Atimeline`;

    for (const theme of ["dark", "light"]) {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 2000, height: 1070 }, colorScheme: theme },
        initScript: makeInitScript(`
          localStorage.setItem("vs.theme", ${JSON.stringify(theme)});
          localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");
        `),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: realPayload })),
        url,
      });

      await page.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.evaluate(() => document.fonts?.ready);
      await page.waitForTimeout(200);

      const m = await page.evaluate(() => {
        const wrap = document.querySelector(".pv-donut-wrap")?.getBoundingClientRect();
        const colEl = document.querySelector(".pv-donut-detail-col");
        const col = colEl?.getBoundingClientRect();
        const media = document.querySelector(".pv-donut-detail-col .pv-detail-media")?.getBoundingClientRect();
        const imgEl = document.querySelector(".pv-donut-detail-col .pv-thumb-lg img:not(.pv-worker-sprite)");
        const img = imgEl?.getBoundingClientRect();
        const imgCs = imgEl ? getComputedStyle(imgEl) : null;
        const pieces = document.querySelector(".pv-donut-detail-col .pv-piece-list")?.getBoundingClientRect();
        const so = document.querySelector("[data-testid='pv-donut-still-open']")?.getBoundingClientRect();
        const soList = document.querySelector(".pv-donut-detail-col .pv-still-open-list");
        const stage = document.querySelector(".pv-donut-stage")?.getBoundingClientRect();
        const labels = [...document.querySelectorAll(".pv-donut-label")];
        const clippedLabels = stage
          ? labels
              .filter((el) => {
                const r = el.getBoundingClientRect();
                return r.left < stage.left - 2 || r.right > stage.right + 2 || r.top < stage.top - 2 || r.bottom > stage.bottom + 2;
              })
              .map((el) => el.textContent?.trim() ?? "")
          : ["no-stage"];
        return {
          wrap: wrap ? { bottom: wrap.bottom } : null,
          col: col ? { w: col.width, top: col.top, bottom: col.bottom, left: col.left, right: col.right } : null,
          media: media ? { w: media.width, h: media.height, top: media.top, bottom: media.bottom, left: media.left, right: media.right } : null,
          img: img ? { w: img.width, h: img.height, top: img.top, bottom: img.bottom, left: img.left, right: img.right, nw: imgEl.naturalWidth, nh: imgEl.naturalHeight, fit: imgCs.objectFit } : null,
          pieces: pieces ? { top: pieces.top, bottom: pieces.bottom } : null,
          so: so ? { bottom: so.bottom } : null,
          colOverflowY: colEl ? colEl.scrollHeight - colEl.clientHeight : 999,
          soOverflowY: soList ? soList.scrollHeight - soList.clientHeight : 999,
          hasChat: Boolean(document.querySelector("#shell-v2-overlord-chat")),
          clippedLabels,
        };
      });

      assert.equal(m.hasChat, true, `${theme}: expected chat open alongside Timeline`);
      assert.deepEqual(m.clippedLabels, [], `${theme}: radial labels clipped outside stage: ${m.clippedLabels.join(", ")}`);
      assert.ok(m.col && m.col.w >= 620, `${theme}: right column should be clearly wider than before (got ${m.col?.w})`);
      assert.ok(m.img && m.img.w >= 580 && m.img.h >= 320, `${theme}: preview image should be clearly bigger than before (got ${m.img?.w}x${m.img?.h})`);
      assert.equal(m.img.fit, "contain", `${theme}: preview image must use object-fit: contain to avoid cropping`);
      assert.ok(m.img.nw > 0 && m.img.nh > 0, `${theme}: preview image must be loaded`);
      assert.ok(
        m.img.left >= m.col.left - 1 && m.img.right <= m.col.right + 1 && m.img.top >= m.col.top - 1 && m.img.bottom <= m.col.bottom + 1,
        `${theme}: whole image must fit inside visible right column (${JSON.stringify({ img: m.img, col: m.col })})`,
      );
      assert.ok(
        m.pieces && m.pieces.top >= m.col.top - 1 && m.pieces.bottom <= m.col.bottom + 1,
        `${theme}: pieces must be visible inside right column without scrolling`,
      );
      assert.equal(m.colOverflowY, 0, `${theme}: right column should not scroll at 2000x1070`);
      assert.equal(m.soOverflowY, 0, `${theme}: Still open (6) should fit without scrolling at 2000x1070`);
      assert.ok(m.so && m.wrap && m.wrap.bottom - m.so.bottom <= 28, `${theme}: no large empty band at bottom (gap=${m.wrap && m.so ? (m.wrap.bottom - m.so.bottom).toFixed(1) : "?"}px)`);

      const openBtn = page.getByTestId("pv-preview-open");
      const lightbox = page.getByTestId("pv-image-lightbox");
      const closeBtn = page.getByTestId("pv-image-lightbox-close");

      // 1. Click opens, close button shuts, focus returns.
      await openBtn.click();
      await lightbox.waitFor({ state: "visible" });
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-image-lightbox-close");
      const lbImg = await page.evaluate(() => {
        const el = document.querySelector(".pv-lightbox-img");
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { w: r.width, h: r.height, fit: getComputedStyle(el).objectFit };
      });
      assert.ok(lbImg && lbImg.w > m.img.w && lbImg.h > m.img.h, `${theme}: lightbox image should be larger than column preview (${JSON.stringify({ lbImg, preview: m.img })})`);
      assert.equal(lbImg.fit, "contain", `${theme}: lightbox image must use object-fit: contain`);
      await closeBtn.click();
      await lightbox.waitFor({ state: "hidden" });
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-preview-open");

      // 2. Enter opens, Escape shuts, focus returns.
      await openBtn.focus();
      await page.keyboard.press("Enter");
      await lightbox.waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await lightbox.waitFor({ state: "hidden" });
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-preview-open");

      // 3. Space opens, click outside image shuts, focus returns.
      await page.keyboard.press("Space");
      await lightbox.waitFor({ state: "visible" });
      await lightbox.click({ position: { x: 10, y: 10 } });
      await lightbox.waitFor({ state: "hidden" });
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-preview-open");

      // 4. Map view drawer large picture opens lightbox and Escape closes only the lightbox (leaving drawer open).
      if (theme === "dark") {
        await openOtherAndSelect(page, "map");
        await page.getByTestId("pv-map-view").waitFor({ state: "visible" });
        await page.getByTestId("pv-map-part-timeline").click();
        await page.getByTestId("pv-map-drawer").waitFor({ state: "visible" });
        const mapOpenBtn = page.locator(".pv-map-drawer [data-testid='pv-preview-open']");
        await mapOpenBtn.waitFor({ state: "visible" });
        await mapOpenBtn.click();
        await lightbox.waitFor({ state: "visible" });
        await page.keyboard.press("Escape");
        await lightbox.waitFor({ state: "hidden" });
        assert.equal(await page.getByTestId("pv-map-drawer").isVisible(), true, "Escape on lightbox must leave Map drawer open");
        await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pv-preview-open");
      }

      await context.close();
    }
  });
});

function makeThreePromisesPayload() {
  const real = loadRealUiPromisePayload().promises[0];
  return {
    promises: [
      {
        ...real,
        id: "ui-complete",
        title: "VibeSquad's UI is complete",
        order: 1,
        updatedAt: "2026-12-25T20:00:00Z",
        parts: real.parts.map((p, i) => ({
          ...p,
          working: i === 4 ? [{ agentId: "hub-ui", title: "Hub UI builder" }] : [],
          ...(i === 4 ? { lastChange: { at: "2026-12-25T20:10:00Z", commit: "aaa1111", title: "Timeline tweak" } } : {}),
        })),
      },
      {
        id: "chat-solid",
        title: "One chat holds everything, and nothing gets lost",
        detail: "Every reply, link and draft stays put across restarts.",
        order: 2,
        updatedAt: "2026-12-25T22:00:00Z",
        groups: [{ id: "chat", title: "Chat guarantees" }],
        parts: Array.from({ length: 10 }, (_, i) => ({
          id: `chat-${i + 1}`,
          title: `Chat part ${i + 1}`,
          groupId: "chat",
          image: i === 0 ? "/ui/promise/one-chat.webp" : "/ui/promise/timeline.webp",
          pieces: [{ id: `c-${i}-1`, text: `Verify chat ${i + 1}`, done: i < 8 }],
          ready: i < 8,
          working: i === 8 || i === 9 ? [{ agentId: `chat-w-${i}`, title: `Chat Worker ${i}` }] : [],
        })),
      },
      {
        id: "release-ready",
        title: "Release builds pass cleanly every time",
        detail: "Signed packages build and install without manual steps.",
        order: 3,
        updatedAt: "2026-12-25T18:00:00Z",
        groups: [{ id: "rel", title: "Release flow" }],
        parts: Array.from({ length: 8 }, (_, i) => ({
          id: `rel-${i + 1}`,
          title: `Release step ${i + 1}`,
          groupId: "rel",
          image: "/ui/promise/release.webp",
          pieces: [{ id: `r-${i}-1`, text: `Check release ${i + 1}`, done: i < 2 }],
          ready: i < 2,
          working: [],
        })),
      },
    ],
  };
}

function makeTwelvePromisesPayload() {
  const base = makeThreePromisesPayload().promises;
  const extras = Array.from({ length: 9 }, (_, idx) => {
    const num = idx + 4;
    const total = 4 + (idx % 7);
    const readyCount = Math.min(total, idx % (total + 1));
    const workingCount = idx % 3 === 0 ? 1 : idx % 4 === 0 ? 2 : 0;
    return {
      id: `extra-${num}`,
      title: `Promise ${num}: Keep workflow step ${num} reliable`,
      detail: `Details for promise ${num}.`,
      order: num,
      updatedAt: `2026-12-25T${String(10 + idx).padStart(2, "0")}:00:00Z`,
      groups: [{ id: `g-${num}`, title: `Group ${num}` }],
      parts: Array.from({ length: total }, (_, pIdx) => ({
        id: `e${num}-p${pIdx + 1}`,
        title: `Part ${pIdx + 1}`,
        groupId: `g-${num}`,
        image: "/ui/promise/home.webp",
        pieces: [{ id: `e${num}-pc${pIdx}`, text: `Check ${pIdx + 1}`, done: pIdx < readyCount }],
        ready: pIdx < readyCount,
        working: pIdx >= readyCount && pIdx < readyCount + workingCount
          ? [{ agentId: `ew-${num}-${pIdx}`, title: `Worker ${num}` }]
          : [],
      })),
    };
  });
  return { promises: [...base, ...extras] };
}

test("Donut promise list, sorting, switching, 12-promise scroll, 1-promise centering, fallbacks, and preview frame fit", { skip, timeout: 180_000 }, async (t) => {
  const shotsRoot = process.env.VS_TEST_SHOTS_DIR || "";
  if (shotsRoot) fs.mkdirSync(shotsRoot, { recursive: true });

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDistWithWebp }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`;
    const threePayload = makeThreePromisesPayload();
    const twelvePayload = makeTwelvePromisesPayload();
    const singlePayload = { promises: [threePayload.promises[0]] };
    const failures = [];
    const check = (cond, msg) => {
      if (!cond) failures.push(msg);
    };

    const desktopViewports = [
      { width: 1366, height: 768 },
      { width: 1440, height: 900 },
      { width: 1920, height: 1080 },
      { width: 2560, height: 1440 },
    ];

    const ringHeightsByVp = new Map();

    // A. 3 promises across desktop viewports in dark & light
    for (const theme of ["dark", "light"]) {
      for (const vp of desktopViewports) {
        const tag = `3p ${vp.width}x${vp.height} ${theme}`;
        const { page, context } = await openPage({
          contextOptions: { viewport: vp, colorScheme: theme },
          initScript: makeInitScript(`
            localStorage.setItem("vs.theme", ${JSON.stringify(theme)});
            localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");
            localStorage.removeItem(${JSON.stringify(PROMISE_SORT_KEY)});
          `),
          routeHandlers: makeRoutes((r) => r.fulfill({ json: threePayload })),
          url,
        });

        await page.getByTestId("pv-donut-promises").waitFor({ state: "visible", timeout: 20_000 });
        await page.evaluate(() => document.fonts?.ready);
        await page.waitForTimeout(150);

        if (shotsRoot && theme === "dark" && (vp.width === 1920 || vp.width === 2560)) {
          await page.screenshot({ path: path.join(shotsRoot, `donut-3p-${vp.width}x${vp.height}-dark.png`) });
        }
        if (shotsRoot && theme === "light" && vp.width === 1920) {
          await page.screenshot({ path: path.join(shotsRoot, `donut-3p-${vp.width}x${vp.height}-light.png`) });
        }

        const report = await page.evaluate((helpersSrc) => {
          eval(helpersSrc);
          const doc = document.documentElement;
          const nav = document.querySelector("[data-testid='pv-donut-promises']");
          const others = document.querySelector(".pv-others");
          const leftCol = document.querySelector(".pv-donut-left");
          const stage = document.querySelector(".pv-donut-stage");
          const detailCol = document.querySelector(".pv-donut-detail-col");
          const svg = document.querySelector(".pv-donut-svg");
          const header = document.querySelector(".pv-donut-header");
          const rows = [...document.querySelectorAll(".pv-promise-nav-row")];
          const labels = [...document.querySelectorAll(".pv-donut-label")];

          const navRect = nav?.getBoundingClientRect();
          const leftRect = leftCol?.getBoundingClientRect();
          const stageRect = stage?.getBoundingClientRect();
          const detailRect = detailCol?.getBoundingClientRect();
          const headerRect = header?.getBoundingClientRect();
          const svgRect = svg?.getBoundingClientRect();
          const vpRect = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };

          const overlaps = [];
          if (stageRect && navRect && rectsOverlap(stageRect, navRect)) overlaps.push("stage↔promises");
          if (navRect && detailRect && rectsOverlap(navRect, detailRect)) overlaps.push("promises↔detail");
          if (navRect && headerRect && rectsOverlap(navRect, headerRect)) overlaps.push("promises↔header");
          for (const lbl of labels) {
            const r = lbl.getBoundingClientRect();
            if (navRect && rectsOverlap(r, navRect)) overlaps.push(`label:${lbl.textContent?.trim()}↔promises`);
            if (detailRect && rectsOverlap(r, detailRect)) overlaps.push(`label:${lbl.textContent?.trim()}↔detail`);
            if (headerRect && rectsOverlap(r, headerRect)) overlaps.push(`label:${lbl.textContent?.trim()}↔header`);
            if (rectOutside(r, vpRect)) overlaps.push(`label:${lbl.textContent?.trim()} outside viewport`);
          }

          const mediaEl = document.querySelector(".pv-donut-detail-col .pv-detail-media");
          const mediaVisible = Boolean(mediaEl && getComputedStyle(mediaEl).display !== "none");
          const thumbEl = document.querySelector(".pv-donut-detail-col .pv-thumb-lg:not([data-missing='true'])");
          const imgEl = thumbEl?.querySelector("img:not(.pv-worker-sprite)");
          const mediaRect = mediaVisible ? mediaEl.getBoundingClientRect() : null;
          const thumbRect = mediaVisible ? thumbEl?.getBoundingClientRect() : null;
          const thumbRatio = thumbRect && thumbRect.height > 0 ? thumbRect.width / thumbRect.height : 0;
          const natRatio = imgEl && imgEl.complete && imgEl.naturalHeight > 0 ? imgEl.naturalWidth / imgEl.naturalHeight : 0;
          const expectedH = thumbRect && natRatio > 0 ? thumbRect.width / natRatio : 0;

          return {
            pageOverflowY: doc.scrollHeight - doc.clientHeight,
            pageOverflowX: doc.scrollWidth - doc.clientWidth,
            navVisible: Boolean(nav && navRect && navRect.height > 40),
            navOutsideViewport: navRect ? rectOutside(navRect, vpRect) : true,
            navOutsideLeft: navRect && leftRect ? rectOutside(navRect, leftRect, 2) : true,
            othersDisplay: others ? getComputedStyle(others).display : "missing",
            rowCount: rows.length,
            rowIds: rows.map((el) => el.getAttribute("data-testid")),
            rowButtons: rows.every((el) => el.tagName === "BUTTON"),
            activeIds: rows.filter((el) => el.getAttribute("aria-current") === "true").map((el) => el.getAttribute("data-testid")),
            svgH: svgRect ? Math.round(svgRect.height) : 0,
            sortLabelled: Boolean(document.querySelector("[data-testid='pv-donut-sort']")?.getAttribute("aria-label")),
            overlaps,
            hasBarsAndCounts: rows.every((el) => {
              const bar = el.querySelector(".pv-promise-nav-bar");
              const cnt = el.querySelector(".pv-promise-nav-count");
              const sub = el.querySelector(".pv-promise-nav-sub");
              return Boolean(bar && cnt && /\d+ of \d+/.test(cnt.textContent ?? "") && sub && (sub.textContent ?? "").trim().length > 0);
            }),
            thumbCheck: mediaRect && thumbRect && imgEl && imgEl.complete && imgEl.naturalWidth > 0 ? {
              thumbW: Math.round(thumbRect.width),
              thumbH: Math.round(thumbRect.height),
              mediaW: Math.round(mediaRect.width),
              mediaH: Math.round(mediaRect.height),
              thumbRatio,
              natRatio,
              heightDiff: Math.abs(thumbRect.height - expectedH),
              thumbBg: getComputedStyle(thumbEl).backgroundColor,
              fit: getComputedStyle(imgEl).objectFit,
            } : null,
          };
        }, MEASURE_HELPERS_SRC);

        check(report.navVisible, `${tag}: promise list should be visible`);
        check(report.othersDisplay === "none", `${tag}: bottom Other promises must be hidden (got ${report.othersDisplay})`);
        check(report.rowCount === 3, `${tag}: expected 3 rows, got ${report.rowCount}`);
        check(report.rowButtons, `${tag}: all rows must be real buttons`);
        check(report.hasBarsAndCounts, `${tag}: each row must have bar, count, and summary line`);
        check(report.sortLabelled, `${tag}: sort control must have aria-label`);
        check(!report.navOutsideViewport, `${tag}: promise list clipped outside viewport`);
        check(!report.navOutsideLeft, `${tag}: promise list overflows left column`);
        check(report.pageOverflowY <= 2 && report.pageOverflowX <= 2, `${tag}: page overflow Y=${report.pageOverflowY} X=${report.pageOverflowX}`);
        check(report.overlaps.length === 0, `${tag}: overlaps: ${report.overlaps.join(", ")}`);
        check(report.activeIds.length === 1 && report.activeIds[0] === "pv-donut-promise-ui-complete", `${tag}: wrong active row ${JSON.stringify(report.activeIds)}`);
        if (vp.width >= 1920) {
          check(Boolean(report.thumbCheck), `${tag}: expected loaded preview image inside .pv-thumb-lg`);
        }
        if (report.thumbCheck) {
          const tc = report.thumbCheck;
          check(tc.fit === "contain", `${tag}: preview image must use object-fit: contain (got ${tc.fit})`);
          check(tc.thumbBg !== "rgb(7, 4, 15)", `${tag}: preview frame must not be pitch-black well (got ${tc.thumbBg})`);
          check(tc.thumbW <= tc.mediaW + 2 && tc.thumbH <= tc.mediaH + 2, `${tag}: preview frame (${tc.thumbW}x${tc.thumbH}) exceeds media box (${tc.mediaW}x${tc.mediaH})`);
          check(Math.abs(tc.thumbRatio - tc.natRatio) < 0.05 && tc.heightDiff <= 6, `${tag}: preview frame (${tc.thumbW}x${tc.thumbH}, ratio ${tc.thumbRatio.toFixed(2)}) must hug picture ratio (${tc.natRatio.toFixed(2)}, heightDiff=${tc.heightDiff.toFixed(1)}px)`);
        }

        if (theme === "dark") ringHeightsByVp.set(`${vp.width}x${vp.height}`, report.svgH);

        // Verify all 4 sorts keep active promise unchanged and order rows correctly
        if (theme === "dark" && vp.width === 1920) {
          const orderIds = async () => page.evaluate(() =>
            [...document.querySelectorAll(".pv-promise-nav-row")].map((el) => el.getAttribute("data-testid")),
          );
          assert.deepEqual(await orderIds(), [
            "pv-donut-promise-ui-complete",
            "pv-donut-promise-chat-solid",
            "pv-donut-promise-release-ready",
          ]);
          await page.getByTestId("pv-donut-sort").selectOption("closest");
          assert.deepEqual(await orderIds(), [
            "pv-donut-promise-chat-solid", // 8/10 = 0.8
            "pv-donut-promise-ui-complete", // 9/15 = 0.6
            "pv-donut-promise-release-ready", // 2/8 = 0.25
          ]);
          assert.equal(await page.getByTestId("pv-donut-promise-ui-complete").getAttribute("aria-current"), "true");

          await page.getByTestId("pv-donut-sort").selectOption("recent");
          assert.deepEqual(await orderIds(), [
            "pv-donut-promise-chat-solid", // 22:00Z
            "pv-donut-promise-ui-complete", // 20:10Z
            "pv-donut-promise-release-ready", // 18:00Z
          ]);
          assert.equal(await page.getByTestId("pv-donut-promise-ui-complete").getAttribute("aria-current"), "true");

          await page.getByTestId("pv-donut-sort").selectOption("working");
          assert.deepEqual(await orderIds(), [
            "pv-donut-promise-chat-solid", // 2 working
            "pv-donut-promise-ui-complete", // 1 working
            "pv-donut-promise-release-ready", // 0 working
          ]);
          assert.equal(await page.getByTestId("pv-donut-promise-ui-complete").getAttribute("aria-current"), "true");

          // Keyboard switch row via Enter
          await page.getByTestId("pv-donut-promise-release-ready").focus();
          const hasFocusOutline = await page.evaluate(() => {
            const ae = document.activeElement;
            if (!ae) return false;
            const cs = getComputedStyle(ae);
            return cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) >= 1;
          });
          check(hasFocusOutline, `${tag}: focused promise row must have visible focus outline`);
          await page.keyboard.press("Enter");
          assert.match(await page.getByTestId("pv-donut-center").innerText(), /2 of 8/);
          assert.equal(await page.getByTestId("pv-donut-promise-release-ready").getAttribute("aria-current"), "true");
        }

        await context.close();
      }
    }

    // B. 12 promises: list scrolls inside its own area, page doesn't grow, ring doesn't shrink
    for (const vp of [{ width: 1920, height: 1080 }, { width: 2560, height: 1440 }]) {
      const tag = `12p ${vp.width}x${vp.height} dark`;
      const { page, context } = await openPage({
        contextOptions: { viewport: vp, colorScheme: "dark" },
        initScript: makeInitScript(`
          localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");
          localStorage.removeItem(${JSON.stringify(PROMISE_SORT_KEY)});
        `),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: twelvePayload })),
        url,
      });
      await page.getByTestId("pv-donut-promises").waitFor({ state: "visible", timeout: 20_000 });
      await page.evaluate(() => document.fonts?.ready);
      await page.waitForTimeout(150);

      if (shotsRoot) {
        await page.screenshot({ path: path.join(shotsRoot, `donut-12p-${vp.width}x${vp.height}-dark.png`) });
      }

      const m = await page.evaluate(() => {
        const doc = document.documentElement;
        const sc = document.querySelector("[data-testid='pv-donut-promises-scroll']");
        const svg = document.querySelector(".pv-donut-svg");
        const nav = document.querySelector("[data-testid='pv-donut-promises']");
        const rows = document.querySelectorAll(".pv-promise-nav-row");
        return {
          rowCount: rows.length,
          pageOverflowY: doc.scrollHeight - doc.clientHeight,
          scrollOverflowY: sc ? sc.scrollHeight - sc.clientHeight : 0,
          svgH: svg ? Math.round(svg.getBoundingClientRect().height) : 0,
          navBottom: nav ? Math.round(nav.getBoundingClientRect().bottom) : 9999,
          vpH: window.innerHeight,
        };
      });

      check(m.rowCount === 12, `${tag}: expected 12 rows, got ${m.rowCount}`);
      check(m.pageOverflowY <= 2, `${tag}: page grew vertically (overflow=${m.pageOverflowY})`);
      check(m.navBottom <= m.vpH + 1, `${tag}: promise list extends past viewport bottom (${m.navBottom} > ${m.vpH})`);
      if (vp.width === 1920) {
        check(m.scrollOverflowY > 10, `${tag}: expected internal scroll for 12 promises at 1920x1080 (overflow=${m.scrollOverflowY})`);
      }
      const baseSvgH = ringHeightsByVp.get(`${vp.width}x${vp.height}`) ?? 0;
      check(m.svgH >= baseSvgH - 2, `${tag}: ring shrank with 12 promises (${m.svgH} < ${baseSvgH})`);
      await context.close();
    }

    // C. 1 promise: no list, no Others bar, ring centered in left column
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: singlePayload })),
        url,
      });
      await page.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.evaluate(() => document.fonts?.ready);
      await page.waitForTimeout(150);
      const m = await page.evaluate(() => {
        const left = document.querySelector(".pv-donut-left")?.getBoundingClientRect();
        const box = document.querySelector(".pv-donut-box")?.getBoundingClientRect();
        return {
          promisesCount: document.querySelectorAll("[data-testid='pv-donut-promises']").length,
          othersCount: document.querySelectorAll(".pv-others").length,
          vCenterDelta: left && box ? Math.abs((left.top + left.bottom) / 2 - (box.top + box.bottom) / 2) : 999,
        };
      });
      check(m.promisesCount === 0, "1p: promise list must not render");
      check(m.othersCount === 0, "1p: Other promises must not render");
      check(m.vCenterDelta <= 20, `1p: ring should be vertically centered (delta=${m.vCenterDelta.toFixed(1)}px)`);
      await context.close();
    }

    // D. Short (1280x620) & narrow (640x900) windows hide promise list and keep Other promises strip
    for (const vp of [{ width: 1280, height: 620 }, { width: 640, height: 900 }]) {
      const tag = `fallback ${vp.width}x${vp.height}`;
      const { page, context } = await openPage({
        contextOptions: { viewport: vp, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: threePayload })),
        url,
      });
      await page.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(100);
      const m = await page.evaluate(() => {
        const nav = document.querySelector("[data-testid='pv-donut-promises']");
        const others = document.querySelector(".pv-others");
        return {
          navDisplay: nav ? getComputedStyle(nav).display : "none",
          othersDisplay: others ? getComputedStyle(others).display : "none",
        };
      });
      check(m.navDisplay === "none", `${tag}: promise list should be hidden (got ${m.navDisplay})`);
      check(m.othersDisplay !== "none", `${tag}: Other promises bar should be visible (got ${m.othersDisplay})`);
      await context.close();
    }

    // E. Phone 390x844 dark & light: scrolls ring + list + other promises together, no horizontal overflow
    for (const theme of ["dark", "light"]) {
      const tag = `phone 390x844 ${theme}`;
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: theme },
        initScript: makeInitScript(`localStorage.setItem("vs.theme", ${JSON.stringify(theme)}); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: threePayload })),
        url: `${baseUrl}/?team=vibesquad`,
      });
      const tlTab = page.locator("#shell-v2-phone-tab-timeline");
      await tlTab.waitFor({ state: "visible", timeout: 20_000 });
      await tlTab.tap();
      await page.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(150);
      const m = await page.evaluate(() => {
        const sc = document.querySelector("[data-testid='pv-phone-donut-scroll']");
        const others = document.querySelector(".pv-others");
        const nav = document.querySelector("[data-testid='pv-donut-promises']");
        return {
          overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          scrollOverflowX: sc ? sc.scrollWidth - sc.clientWidth : 0,
          othersVisible: Boolean(others && getComputedStyle(others).display !== "none"),
          navHidden: !nav || getComputedStyle(nav).display === "none",
        };
      });
      check(m.overflowX <= 2, `${tag}: page horizontal overflow=${m.overflowX}`);
      check(m.scrollOverflowX <= 2, `${tag}: phone scroll horizontal overflow=${m.scrollOverflowX}`);
      check(m.othersVisible, `${tag}: Other promises should stay visible on phone`);
      check(m.navHidden, `${tag}: desktop promise list should be hidden on phone`);
      await context.close();
    }

    // F. Non-16:9 preview image (4:3) hugs picture without black band or cropping
    {
      const svg4x3 = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#4f46e5"/><text x="400" y="300" fill="#fff" font-size="48" text-anchor="middle">4:3</text></svg>`;
      const customPayload = {
        promises: [
          {
            ...threePayload.promises[0],
            parts: [
              {
                ...threePayload.promises[0].parts[0],
                id: "four-three",
                image: "/ui/promise/ratio-4x3.svg",
                ready: false,
                working: [{ agentId: "w1", title: "Worker" }],
              },
              ...threePayload.promises[0].parts.slice(1),
            ],
          },
          threePayload.promises[1],
        ],
      };
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");`),
        routeHandlers: [
          ["**/ui/promise/ratio-4x3.svg", (r) => r.fulfill({ status: 200, contentType: "image/svg+xml", body: svg4x3 })],
          ...makeRoutes((r) => r.fulfill({ json: customPayload })),
        ],
        url,
      });
      await page.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForFunction(() => {
        const img = document.querySelector(".pv-donut-detail-col .pv-thumb-lg img:not(.pv-worker-sprite)");
        return img && img.complete && img.naturalWidth === 800;
      });
      await page.waitForTimeout(100);
      const m = await page.evaluate(() => {
        const thumb = document.querySelector(".pv-donut-detail-col .pv-thumb-lg");
        const img = thumb?.querySelector("img:not(.pv-worker-sprite)");
        const tRect = thumb?.getBoundingClientRect();
        const iRect = img?.getBoundingClientRect();
        const tBg = thumb ? getComputedStyle(thumb).backgroundColor : "";
        return {
          thumbRatio: tRect ? tRect.width / tRect.height : 0,
          imgRatio: iRect ? iRect.width / iRect.height : 0,
          natRatio: img ? img.naturalWidth / img.naturalHeight : 0,
          fit: img ? getComputedStyle(img).objectFit : "",
          tBg,
        };
      });
      check(m.fit === "contain", `4:3 preview must use object-fit: contain (got ${m.fit})`);
      check(Math.abs(m.thumbRatio - m.natRatio) < 0.08, `4:3 preview frame ratio (${m.thumbRatio.toFixed(2)}) should match picture (${m.natRatio.toFixed(2)})`);
      check(m.tBg !== "rgb(7, 4, 15)", `4:3 preview background must not be pitch-black well (got ${m.tBg})`);
      await context.close();
    }

    assert.deepEqual(failures, [], `Donut promise nav checks failed:\n${failures.join("\n")}`);
  });
});

test("Donut list search, one-line short-window rows, hover titles, arrow keys, working-unavailable sort fallback, and tall Map drawer preview cap", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDistWithWebp }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`;
    const threePayload = makeThreePromisesPayload();
    const longTitlePayload = {
      promises: threePayload.promises.map((p, idx) =>
        idx === 0
          ? { ...p, title: "A very long promise title that truncates cleanly in narrow sidebars and reveals fully on hover" }
          : p,
      ),
    };

    // 1. Search, full hover titles, arrow-key roving focus (Enter & Space), and one-line rows at 1366x768
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1366, height: 768 }, colorScheme: "dark" },
        initScript: makeInitScript(`
          localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");
          localStorage.removeItem(${JSON.stringify(PROMISE_SORT_KEY)});
        `),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: longTitlePayload })),
        url,
      });
      await page.getByTestId("pv-donut-promises").waitFor({ state: "visible", timeout: 20_000 });
      await page.evaluate(() => document.fonts?.ready);
      await page.waitForTimeout(100);

      // One-line rows & full hover titles on short window (1366x768)
      const rowMetrics = await page.evaluate(() => {
        const rows = [...document.querySelectorAll(".pv-promise-nav-row")];
        return rows.map((row) => {
          const titleEl = row.querySelector(".pv-promise-nav-title");
          const subEl = row.querySelector(".pv-promise-nav-sub");
          return {
            height: Math.round(row.getBoundingClientRect().height),
            titleAttr: titleEl?.getAttribute("title") ?? "",
            rowTitleAttr: row.getAttribute("title") ?? "",
            subDisplay: subEl ? getComputedStyle(subEl).display : "",
            tabIndex: row.getAttribute("tabindex"),
          };
        });
      });
      assert.equal(rowMetrics.length, 3);
      for (const rm of rowMetrics) {
        assert.ok(rm.height <= 32, `expected one-line row <= 32px at 1366x768, got ${rm.height}px`);
        assert.equal(rm.subDisplay, "none", "subtitle line must be hidden on short windows");
        assert.ok(rm.titleAttr.length > 0, "title span must have hover title attribute");
        assert.ok(rm.rowTitleAttr.includes(rm.titleAttr), "row button title must include full promise title");
      }
      assert.equal(rowMetrics[0].titleAttr, longTitlePayload.promises[0].title);
      assert.equal(rowMetrics.filter((r) => r.tabIndex === "0").length, 1, "roving tabIndex should expose exactly one tab stop");

      // Search filters rows, shows empty state, Escape clears, ArrowDown jumps into list
      const search = page.getByTestId("pv-donut-search");
      await search.fill("release");
      assert.equal(await page.locator(".pv-promise-nav-row").count(), 1);
      assert.match(await page.locator(".pv-donut-promises-title").innerText(), /1 of 3/);
      await search.fill("zzzz-no-match");
      await page.getByTestId("pv-donut-search-empty").waitFor({ state: "visible" });
      await search.press("Escape");
      assert.equal(await search.inputValue(), "");
      assert.equal(await page.locator(".pv-promise-nav-row").count(), 3);

      // Clear button also resets
      await search.fill("chat");
      assert.equal(await page.locator(".pv-promise-nav-row").count(), 1);
      await page.getByTestId("pv-donut-search-clear").click();
      assert.equal(await search.inputValue(), "");
      assert.equal(await page.locator(".pv-promise-nav-row").count(), 3);

      // Arrow keys move focus with wrapping and Home/End without auto-selecting; Enter/Space activate
      await search.press("ArrowDown");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "pv-donut-promise-ui-complete");
      await page.keyboard.press("ArrowDown");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "pv-donut-promise-chat-solid");
      // Active promise did not change on arrow move
      assert.equal(await page.getByTestId("pv-donut-promise-ui-complete").getAttribute("aria-current"), "true");
      await page.keyboard.press("End");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "pv-donut-promise-release-ready");
      await page.keyboard.press("ArrowDown"); // wraps to first
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "pv-donut-promise-ui-complete");
      await page.keyboard.press("ArrowUp"); // wraps to last
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "pv-donut-promise-release-ready");
      await page.keyboard.press("Home");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "pv-donut-promise-ui-complete");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Space");
      assert.equal(await page.getByTestId("pv-donut-promise-chat-solid").getAttribute("aria-current"), "true");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      assert.equal(await page.getByTestId("pv-donut-promise-release-ready").getAttribute("aria-current"), "true");

      await context.close();
    }

    // 2. "Being worked on" sort when workingUnavailable=true falls back deterministically to Our order and shows status note
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
        initScript: makeInitScript(`
          localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");
          localStorage.setItem(${JSON.stringify(PROMISE_SORT_KEY)}, "working");
        `),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: { ...threePayload, workingUnavailable: true } })),
        url,
      });
      await page.getByTestId("pv-donut-promises").waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(await page.getByTestId("pv-donut-sort").inputValue(), "working");
      await page.getByTestId("pv-donut-sort-note").waitFor({ state: "visible" });
      assert.match(await page.getByTestId("pv-donut-sort-note").innerText(), /Workers unavailable/i);
      const orderIds = await page.evaluate(() =>
        [...document.querySelectorAll(".pv-promise-nav-row")].map((el) => el.getAttribute("data-testid")),
      );
      // Should stay in Our order (not promote chat-solid's stale 2 workers above ui-complete)
      assert.deepEqual(orderIds, [
        "pv-donut-promise-ui-complete",
        "pv-donut-promise-chat-solid",
        "pv-donut-promise-release-ready",
      ]);
      await context.close();
    }

    // 3. Very tall portrait image (400x1600, 1:4) is capped inside Map drawer (desktop 1440x900 and phone 390x844)
    {
      const tallSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="1600"><rect width="400" height="1600" fill="#4f46e5"/><text x="200" y="800" fill="#fff" font-size="36" text-anchor="middle">TALL</text></svg>`;
      const tallPayload = {
        promises: [
          {
            ...threePayload.promises[0],
            parts: [
              {
                ...threePayload.promises[0].parts[0],
                id: "tall-shot",
                title: "Tall shot",
                image: "/ui/promise/tall-400x1600.svg",
                ready: false,
                working: [],
              },
              ...threePayload.promises[0].parts.slice(1),
            ],
          },
        ],
      };

      // Desktop 1440x900
      {
        const { page, context } = await openPage({
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
          routeHandlers: [
            ["**/ui/promise/tall-400x1600.svg", (r) => r.fulfill({ status: 200, contentType: "image/svg+xml", body: tallSvg })],
            ...makeRoutes((r) => r.fulfill({ json: tallPayload })),
          ],
          url,
        });
        await page.getByTestId("pv-map-part-tall-shot").click();
        await page.getByTestId("pv-map-drawer").waitFor({ state: "visible", timeout: 20_000 });
        await page.waitForFunction(() => {
          const img = document.querySelector(".pv-map-drawer .pv-thumb-lg img:not(.pv-worker-sprite)");
          return img && img.complete && img.naturalHeight === 1600;
        });
        await page.waitForTimeout(100);
        const m = await page.evaluate(() => {
          const thumb = document.querySelector(".pv-map-drawer .pv-thumb-lg");
          const drawer = document.querySelector(".pv-map-drawer");
          const tr = thumb?.getBoundingClientRect();
          const dr = drawer?.getBoundingClientRect();
          return {
            thumbW: tr ? Math.round(tr.width) : 0,
            thumbH: tr ? Math.round(tr.height) : 0,
            drawerH: dr ? Math.round(dr.height) : 0,
          };
        });
        assert.ok(m.thumbH > 0 && m.thumbH <= 324, `desktop Map drawer tall picture must be capped <= 324px, got ${m.thumbH}px`);
        assert.ok(m.thumbW > 0 && m.thumbW <= 90, `desktop Map drawer tall picture should preserve ~1:4 ratio (got ${m.thumbW}x${m.thumbH})`);
        await context.close();
      }

      // Phone 390x844
      {
        const { page, context } = await openPage({
          contextOptions: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: "dark" },
          initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`),
          routeHandlers: [
            ["**/ui/promise/tall-400x1600.svg", (r) => r.fulfill({ status: 200, contentType: "image/svg+xml", body: tallSvg })],
            ...makeRoutes((r) => r.fulfill({ json: tallPayload })),
          ],
          url: `${baseUrl}/?team=vibesquad`,
        });
        const tlTab = page.locator("#shell-v2-phone-tab-timeline");
        await tlTab.waitFor({ state: "visible", timeout: 20_000 });
        await tlTab.tap();
        await openOtherAndSelect(page, "map", "tap");
        await page.getByTestId("pv-map-part-tall-shot").tap();
        await page.getByTestId("pv-map-drawer").waitFor({ state: "visible", timeout: 20_000 });
        await page.waitForFunction(() => {
          const img = document.querySelector(".pv-map-drawer .pv-thumb-lg img:not(.pv-worker-sprite)");
          return img && img.complete && img.naturalHeight === 1600;
        });
        await page.waitForTimeout(100);
        const m = await page.evaluate(() => {
          const tr = document.querySelector(".pv-map-drawer .pv-thumb-lg")?.getBoundingClientRect();
          return {
            thumbW: tr ? Math.round(tr.width) : 0,
            thumbH: tr ? Math.round(tr.height) : 0,
          };
        });
        assert.ok(m.thumbH > 0 && m.thumbH <= 304, `phone Map drawer tall picture must be capped <= 304px, got ${m.thumbH}px`);
        assert.ok(m.thumbW > 0 && m.thumbW <= 85, `phone Map drawer tall picture should preserve ~1:4 ratio (got ${m.thumbW}x${m.thumbH})`);
        await context.close();
      }
    }
  });
});

test("Donut preview renders picture cleanly at 390x844 and ImageLightbox shows fallback on image error", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDistWithWebp }, async ({ baseUrl, openPage }) => {
    const svgImg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500"><rect width="800" height="500" fill="#2b3a67"/></svg>`;
    const payload = makeDemoPromisesPayload();

    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: "dark" },
      initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");`),
      routeHandlers: [
        ["**/ui/promise/*.webp", (r) => r.fulfill({ status: 200, contentType: "image/svg+xml", body: svgImg })],
        ...makeRoutes((r) => r.fulfill({ json: payload })),
      ],
      url: `${baseUrl}/?team=vibesquad`,
    });

    const tlTab = page.locator("#shell-v2-phone-tab-timeline");
    await tlTab.waitFor({ state: "visible", timeout: 20_000 });
    await tlTab.tap();
    await page.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForFunction(() => {
      const img = document.querySelector(".pv-phone-preview-media .pv-thumb-lg img:not(.pv-worker-sprite)");
      return img && img.complete && img.naturalWidth === 800;
    });
    const layout = await page.evaluate(() => {
      const img = document.querySelector(".pv-phone-preview-media .pv-thumb-lg img:not(.pv-worker-sprite)");
      const card = document.querySelector(".pv-phone-preview-media");
      const ir = img?.getBoundingClientRect();
      const cr = card?.getBoundingClientRect();
      return {
        imgW: ir ? ir.width : 0,
        imgH: ir ? ir.height : 0,
        fitsX: Boolean(ir && cr && ir.left >= cr.left - 2 && ir.right <= cr.right + 2),
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    assert.ok(layout.imgW > 0 && layout.imgH > 0, `Donut preview picture should have non-zero size at 390x844: ${JSON.stringify(layout)}`);
    assert.equal(layout.fitsX, true, `Donut preview picture must fit inside its preview card at 390x844: ${JSON.stringify(layout)}`);
    assert.ok(layout.docOverflow <= 0, `No horizontal overflow on Donut at 390x844: ${JSON.stringify(layout)}`);

    // Open lightbox and verify ImageLightbox shows fallback on image error instead of broken <img>.
    await page.locator(".pv-phone-preview-media [data-testid='pv-preview-open']").tap();
    const lightbox = page.getByTestId("pv-image-lightbox");
    await lightbox.waitFor({ state: "visible" });
    await page.evaluate(() => {
      const img = document.querySelector(".pv-lightbox-img");
      if (img) img.dispatchEvent(new Event("error"));
    });
    await page.getByTestId("pv-image-lightbox-error").waitFor({ state: "visible" });
    assert.match(await page.getByTestId("pv-image-lightbox-error").innerText(), /Preview could not be loaded/);
    assert.equal(await page.locator(".pv-lightbox-img").count(), 0, "broken img must be replaced by fallback");
    await page.keyboard.press("Escape");
    await lightbox.waitFor({ state: "hidden" });
    await context.close();
  });
});
