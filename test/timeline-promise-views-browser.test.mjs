import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession, REPO_ROOT } from "../scripts/ui-overlap/env.mjs";
import { PROMISE_VIEW_KEY } from "../src/timelinePromiseLogic.ts";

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

    // 1. Populated promises: Map default, drawer doesn't move map, Donut switching, Other promises, remember choice
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
        initScript: makeInitScript(),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: makeDemoPromisesPayload() })),
        url,
      });

      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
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
      await page.getByTestId("pv-switch-donut").click();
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

      // Clicking another promise swaps it into view
      await page.getByTestId("pv-other-one-chat-solid").click();
      assert.match(await page.getByTestId("pv-donut-center").innerText(), /7 of 9/);

      // Reload remembers Donut
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(await page.evaluate((k) => localStorage.getItem(k), PROMISE_VIEW_KEY), "donut");

      // Switch to Timeline shows existing bar view unchanged and remembers it
      await page.getByTestId("pv-switch-timeline").click();
      await page.getByTestId("feature-gantt").waitFor({ state: "visible" });
      assert.equal(await page.evaluate((k) => localStorage.getItem(k), PROMISE_VIEW_KEY), "timeline");
      await context.close();
    }

    // 2. Empty promises -> bar view, NO switch, and NO flash of Map or Timeline during slow load
    {
      let release;
      const gate = new Promise((res) => { release = res; });
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.removeItem(${JSON.stringify(PROMISE_VIEW_KEY)});`),
        routeHandlers: makeRoutes(async (r) => {
          await gate;
          await r.fulfill({ json: { promises: [] } });
        }),
        url,
      });
      // L2 + H1: During initial load, quiet placeholder shows (neither FeatureGantt nor Map view flashes) and the switch stays reachable so Timeline is not blocked
      await page.getByTestId("pv-loading-placeholder").waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(await page.getByTestId("feature-gantt").count(), 0);
      assert.equal(await page.getByTestId("pv-map-view").count(), 0);
      assert.equal(await page.getByTestId("pv-switch-timeline").isVisible(), true);
      release();
      await page.getByTestId("feature-gantt").waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(250);
      assert.equal(await page.getByTestId("pv-switch").count(), 0);
      await context.close();
    }

    // 3. Error state (500) -> says could not load, never "0 of 0"
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.removeItem(${JSON.stringify(PROMISE_VIEW_KEY)});`),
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
        initScript: makeInitScript(`localStorage.removeItem(${JSON.stringify(PROMISE_VIEW_KEY)});`),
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
          initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "donut");`),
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
          initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "donut");`),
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
          initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "donut");`),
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
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "map");`),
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
        localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "map");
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
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "map");`),
        routeHandlers: makeRoutes((r) => r.fulfill({ json: makeDemoPromisesPayload() })),
        url,
      });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      const mapOverflow = await page.evaluate(() => {
        const el = document.querySelector(".pv-map-scroll");
        return el ? el.scrollHeight - el.clientHeight : 999;
      });
      assert.ok(mapOverflow <= 2, `Map scrolled by ${mapOverflow}px at ${vp.width}x${vp.height}`);
      await page.getByTestId("pv-switch-donut").click();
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
        window.__firstLoadTimers = [];
        window.setTimeout = (fn, ms, ...args) => {
          if (ms === 20000) {
            const id = __origSetTimeout(fn, ms, ...args);
            window.__firstLoadTimers.push({ id, fn: () => fn(...args) });
            return id;
          }
          return __origSetTimeout(fn, ms, ...args);
        };
      `;
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1500, height: 812 }, colorScheme: "dark" },
        initScript: makeInitScript(`localStorage.removeItem(${JSON.stringify(PROMISE_VIEW_KEY)});\n${timeoutHook}`),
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
      // Timeline is reachable immediately even while the first promises GET is hung
      await page.getByTestId("pv-switch-timeline").click();
      await page.getByTestId("feature-gantt").waitFor({ state: "visible", timeout: 20_000 });

      // Trigger the FIRST_LOAD_MS abort timer registered by useTimelinePromises
      const firedCount = await page.evaluate(() => {
        const list = window.__firstLoadTimers ?? [];
        for (const t of list) {
          window.clearTimeout(t.id);
          t.fn();
        }
        return list.length;
      });
      assert.equal(firedCount, 1, "Expected exactly one FIRST_LOAD_MS timeout timer for timeline-promises");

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
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "map");`),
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
        initScript: makeInitScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "map");`),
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
          localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "timeline");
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
            localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "map");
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
        await page.getByTestId("pv-switch-donut").click();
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
