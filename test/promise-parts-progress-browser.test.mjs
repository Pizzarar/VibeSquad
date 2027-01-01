import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession, REPO_ROOT } from "../scripts/ui-overlap/env.mjs";
import { PROMISE_VIEW_KEY_V2 } from "../src/timelinePromiseLogic.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const DIST_FONTS_DIR = path.join(REPO_ROOT, "dist", "fonts");
const SHOTS_DIR = process.env.VS_TEST_SHOTS_DIR || "";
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

async function serveDist() {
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

function makeSamplePayload({ workingUnavailable = false } = {}) {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "docs", "promises", "vibesquad-ui.json"), "utf8"));
  return {
    workingUnavailable,
    promises: [
      {
        ...raw,
        updatedAt: "2027-01-01T14:40:00Z",
        parts: raw.parts.map((p) => {
          const ready = p.pieces.length > 0 && p.pieces.every((pc) => pc.done);
          let working = [];
          if (p.id === "timeline") {
            // Multiple workers on one part MUST still count as 1 active part (never 3).
            working = [
              { agentId: "ag-1", title: "Builder A" },
              { agentId: "ag-2", title: "Builder B" },
              { agentId: "ag-3", title: "Reviewer C" },
            ];
          } else if (p.id === "wireframe") {
            working = [{ agentId: "ag-4", title: "Designer D" }];
          }
          return { ...p, ready, working };
        }),
      },
    ],
  };
}

const DEMO_TEAMS = [
  {
    id: "vibesquad",
    name: "VibeSquad",
    color: "#b07cf5",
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
];

function makeRoutes(payload) {
  return [
    ["**/fonts/*.woff2", (r) => {
      const fname = path.basename(new URL(r.request().url()).pathname);
      const fpath = path.join(DIST_FONTS_DIR, fname);
      if (fs.existsSync(fpath)) return r.fulfill({ status: 200, contentType: "font/woff2", body: fs.readFileSync(fpath) });
      return r.continue();
    }],
    ["**/api/teams", (r) => r.fulfill({ json: { teams: DEMO_TEAMS, folders: [] } })],
    [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
    ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
    ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
    ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
    [/\/__vibesquad\/scheduler\/status(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, projects: { vibesquad: { waveNumber: 4 } }, work: [], laneNext: {}, promises: [], history: { units: [] } } })],
    [/\/__vibesquad\/bugs\/hits(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
    [/\/__vibesquad\/leave(?:\?|$)/, (r) => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
    [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
    ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
    [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, items: [], proposals: [] } })],
    ["**/__vibesquad/proposals/find?*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
    [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: [], hasOlder: false } })],
    [/\/__vibesquad\/timeline-promises(?:\?|$)/, (r) => r.fulfill({ json: payload })],
  ];
}

function makeInitScript(theme, mode) {
  return `
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.theme", ${JSON.stringify(theme)});
    localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, ${JSON.stringify(mode)});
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

test("Map view parallel progress counts parts without worker-count concurrency, supports keyboard drilldown and focus restore, and fits 1440x900/1280x620/640x900", { skip, timeout: 120_000 }, async (t) => {
  const payload = makeSamplePayload();
  const readyCount = payload.promises[0].parts.filter((p) => p.ready).length;
  const activeCount = 2; // timeline (3 workers -> 1 part) + wireframe (1 worker -> 1 part)
  const waitingCount = payload.promises[0].parts.length - readyCount - activeCount;

  if (SHOTS_DIR) fs.mkdirSync(SHOTS_DIR, { recursive: true });

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`;

    for (const vp of [{ width: 1440, height: 900 }, { width: 1280, height: 620 }, { width: 640, height: 900 }]) {
      const { page, context } = await openPage({
        contextOptions: { viewport: vp, colorScheme: "dark" },
        initScript: makeInitScript("dark", "map"),
        routeHandlers: makeRoutes(payload),
        url,
      });

      await page.getByTestId("ppp-root").waitFor({ state: "visible", timeout: 20_000 });
      await page.evaluate(() => document.fonts?.ready);
      await page.waitForTimeout(150);

      assert.equal(await page.getByTestId("ppp-count-active").locator(".ppp-badge-num").textContent(), String(activeCount));
      assert.equal(await page.getByTestId("ppp-count-waiting").locator(".ppp-badge-num").textContent(), String(waitingCount));
      assert.equal(await page.getByTestId("ppp-count-completed").locator(".ppp-badge-num").textContent(), String(readyCount));
      assert.equal(await page.getByTestId("ppp-count-unknown").locator(".ppp-badge-num").textContent(), "0");

      // Active parts appear first, keyboard ArrowRight moves focus to wireframe, Enter opens existing drawer, Escape restores focus.
      const timelineBtn = page.getByTestId("ppp-part-timeline");
      const wireframeBtn = page.getByTestId("ppp-part-wireframe");
      await timelineBtn.focus();
      await page.keyboard.press("ArrowRight");
      assert.equal(await wireframeBtn.evaluate((el) => document.activeElement === el), true, `ArrowRight should focus wireframe at ${vp.width}x${vp.height}`);

      await page.keyboard.press("Enter");
      await page.getByTestId("pv-map-drawer").waitFor({ state: "visible" });
      assert.match(await page.getByTestId("pv-map-drawer").textContent(), /Wireframe/);

      await page.keyboard.press("Escape");
      await page.getByTestId("pv-map-drawer").waitFor({ state: "hidden" });
      await page.waitForTimeout(80);
      assert.equal(await wireframeBtn.evaluate((el) => document.activeElement === el), true, `Escape should restore focus to parallel progress trigger at ${vp.width}x${vp.height}`);

      if (vp.width === 1440 || vp.width === 1280) {
        const overflow = await page.evaluate(() => {
          const sc = document.querySelector(".pv-map-scroll");
          return sc ? { y: sc.scrollHeight - sc.clientHeight, x: sc.scrollWidth - sc.clientWidth } : { y: 999, x: 999 };
        });
        assert.ok(overflow.x <= 2, `Map horizontal overflow ${overflow.x}px at ${vp.width}x${vp.height}`);
        assert.ok(overflow.y <= 2, `Map vertical overflow ${overflow.y}px at ${vp.width}x${vp.height}`);
      } else {
        const docOverflowX = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert.ok(docOverflowX <= 2, `Narrow doc horizontal overflow ${docOverflowX}px at ${vp.width}x${vp.height}`);
      }

      if (SHOTS_DIR && vp.width === 1440) {
        await page.screenshot({ path: path.join(SHOTS_DIR, "parts-map-desktop-1440x900.png") });
      }
      if (SHOTS_DIR && vp.width === 640) {
        await page.screenshot({ path: path.join(SHOTS_DIR, "parts-map-narrow-640x900.png") });
      }

      await context.close();
    }
  });
});

test("Donut view parallel progress shows unknown state cleanly when workers unavailable, plus light theme screenshot", { skip, timeout: 120_000 }, async (t) => {
  const unavailablePayload = makeSamplePayload({ workingUnavailable: true });
  const readyCount = unavailablePayload.promises[0].parts.filter((p) => p.ready).length;
  const unknownCount = unavailablePayload.promises[0].parts.length - readyCount;

  if (SHOTS_DIR) fs.mkdirSync(SHOTS_DIR, { recursive: true });

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`;
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "light" },
      initScript: makeInitScript("light", "donut"),
      routeHandlers: makeRoutes(unavailablePayload),
      url,
    });

    await page.getByTestId("ppp-root").waitFor({ state: "visible", timeout: 20_000 });
    await page.evaluate(() => document.fonts?.ready);
    await page.waitForTimeout(150);

    assert.equal(await page.getByTestId("ppp-count-active").locator(".ppp-badge-num").textContent(), "0");
    assert.equal(await page.getByTestId("ppp-count-waiting").locator(".ppp-badge-num").textContent(), "0");
    assert.equal(await page.getByTestId("ppp-count-completed").locator(".ppp-badge-num").textContent(), String(readyCount));
    assert.equal(await page.getByTestId("ppp-count-unknown").locator(".ppp-badge-num").textContent(), String(unknownCount));

    // Drill down to an unknown part via keyboard inside Donut strip.
    const partBtn = page.getByTestId("ppp-part-timeline");
    assert.equal(await partBtn.getAttribute("data-state"), "unknown");
    await partBtn.focus();
    await page.keyboard.press("Enter");
    assert.match(await page.getByTestId("pv-detail").textContent(), /Could not load who is working/);

    // Verify no horizontal overflow, zero label overlap with strip, and capture light screenshot.
    const layout = await page.evaluate(() => {
      const strip = document.querySelector("[data-testid='ppp-root']")?.getBoundingClientRect();
      const labels = [...document.querySelectorAll(".pv-donut-label")].map((el) => ({
        text: el.textContent?.trim() ?? "",
        r: el.getBoundingClientRect(),
      }));
      const overlaps = strip
        ? labels
            .filter(({ r }) => !(r.right <= strip.left || r.left >= strip.right || r.bottom <= strip.top || r.top >= strip.bottom))
            .map(({ text }) => text)
        : ["missing-strip"];
      return {
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        overlaps,
      };
    });
    assert.ok(layout.overflowX <= 2, `Donut horizontal overflow ${layout.overflowX}px`);
    assert.deepEqual(layout.overlaps, [], `Donut parallel progress overlaps labels: ${layout.overlaps.join(", ")}`);
    if (SHOTS_DIR) {
      await page.screenshot({ path: path.join(SHOTS_DIR, "parts-donut-light-1440x900.png") });
    }

    await context.close();
  });
});
