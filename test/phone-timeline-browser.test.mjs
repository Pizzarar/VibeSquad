import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { build as viteBuild } from "vite";
import react from "@vitejs/plugin-react";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession, REPO_ROOT } from "../scripts/ui-overlap/env.mjs";
import { PROMISE_VIEW_KEY, PROMISE_VIEW_KEY_V2 } from "../src/timelinePromiseLogic.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const SHOTS_OUT = process.env.PHONE_TIMELINE_SHOTS_DIR || "";
const PUBLIC_FONTS_DIR = path.join(REPO_ROOT, "public", "fonts");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function loadTwoPromisesPayload() {
  const ui = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "docs", "promises", "vibesquad-ui.json"), "utf8"));
  const andP = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "docs", "promises", "android-app.json"), "utf8"));
  return {
    promises: [
      {
        ...ui,
        updatedAt: "2026-12-25T13:00:00Z",
        parts: ui.parts.map((p) => ({
          ...p,
          ready: p.pieces.length > 0 && p.pieces.every((pc) => pc.done),
          working: p.id === "timeline" ? [{ agentId: "hub-ui", title: "Hub UI builder" }] : [],
        })),
      },
      {
        ...andP,
        updatedAt: "2026-12-25T13:00:00Z",
        parts: andP.parts.map((p) => ({
          ...p,
          ready: p.pieces.length > 0 && p.pieces.every((pc) => pc.done),
          working: [],
        })),
      },
    ],
  };
}

let sharedHarness = null;
const payload = loadTwoPromisesPayload();

async function buildAndServeHarness() {
  const tmpBase = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || os.tmpdir();
  fs.mkdirSync(tmpBase, { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(tmpBase, "phone-tl-harness-"));
  const outDir = path.join(stageDir, "out");
  const entryTsx = path.join(stageDir, "main.tsx");
  const indexHtml = path.join(stageDir, "index.html");

  const srcDir = path.join(REPO_ROOT, "src");
  const publicDir = path.join(REPO_ROOT, "public");

  fs.writeFileSync(
    indexHtml,
    `<!doctype html>
<html lang="en" data-theme="dark" data-skin="final-mock" data-vibe="boring">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <title>Phone Timeline Harness</title>
  </head>
  <body style="margin:0;padding:0;overflow:hidden;">
    <div id="root"></div>
    <script type="module" src="./main.tsx"></script>
  </body>
</html>`,
  );

  // Load the real app CSS stack (styles, boring, boring-fonts, final-mock skin, cockpit)
  // and mount PhoneTimeline inside PhoneCockpit's flex shell above a bottom tab bar.
  fs.writeFileSync(
    entryTsx,
    `import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import ${JSON.stringify(path.join(srcDir, "styles.css"))};
import ${JSON.stringify(path.join(srcDir, "boring.css"))};
import ${JSON.stringify(path.join(srcDir, "boring-fonts.css"))};
import ${JSON.stringify(path.join(srcDir, "shellV2MockSkin.css"))};
import ${JSON.stringify(path.join(srcDir, "shellV2Cockpit.css"))};
import { PhoneTimeline, useTimelinePromises } from ${JSON.stringify(path.join(srcDir, "ShellV2Timeline.tsx"))};
import { TimelinePromiseView } from ${JSON.stringify(path.join(srcDir, "TimelinePromiseViews.tsx"))};

function DesktopHarness({ project }: { project: string }) {
  const feed = useTimelinePromises(project);
  const [mode, setMode] = useState<"map" | "donut">("map");
  const promises = feed.state.kind === "ok" ? feed.state.promises : [];
  const loading = feed.state.kind === "loading";
  const error = feed.state.kind === "error" ? feed.state.message : feed.state.kind === "ok" ? feed.state.refreshError : null;
  return (
    <div className="shell-v2-timeline" style={{ width: "100vw", height: "100vh", display: "flex", flexDirection: "column" }}>
      <TimelinePromiseView
        promises={promises}
        mode={mode}
        onModeChange={(next) => setMode(next === "donut" ? "donut" : "map")}
        projectName="VibeSquad"
        loading={loading}
        error={error}
        onRetry={feed.refresh}
      />
    </div>
  );
}

function Harness() {
  const params = new URLSearchParams(window.location.search);
  const isDesktop = params.get("desktop") === "1";
  const [project, setProject] = useState<string | undefined>(() => {
    const p = params.get("project");
    return p === "none" ? undefined : (p || "vibesquad");
  });
  const [tab, setTab] = useState<"timeline" | "chat">("timeline");
  if (isDesktop) return <DesktopHarness project={project || "vibesquad"} />;
  return (
    <div className="phone-cockpit" data-vibe="boring" data-testid="harness-shell">
      <header className="phone-bar" style={{ flex: "0 0 auto", minHeight: 48 }}>
        <span className="mock-px" style={{ fontWeight: 700, fontSize: 15 }}>VibeSquad</span>
        <span className="phone-bar-spacer" />
        <button type="button" className="btn ghost small" onClick={() => setProject("vibesquad")} style={{ minHeight: 36 }}>
          VS
        </button>
      </header>
      <div className="phone-body">
        <div className="phone-chat" id="shell-v2-phone-panel" role="tabpanel" data-testid="harness-panel">
          {tab === "timeline" ? (
            <PhoneTimeline project={project} projectName="VibeSquad" onAskOverlord={() => { (window as any).__askedOverlord = true; }} />
          ) : (
            <div data-testid="harness-chat-placeholder">Chat</div>
          )}
        </div>
      </div>
      <nav className="shell-v2-phone-tabs" role="tablist" aria-label="Cockpit" data-testid="harness-bottom-tabs">
        <button type="button" role="tab" aria-selected={tab === "chat"} data-testid="harness-tab-chat" onClick={() => setTab("chat")}>Chat</button>
        <button type="button" role="tab" aria-selected={tab === "timeline"} data-testid="harness-tab-timeline" onClick={() => setTab("timeline")}>Timeline</button>
        <button type="button" role="tab" aria-selected="false">Needs you</button>
        <button type="button" role="tab" aria-selected="false">Projects</button>
      </nav>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
`,
  );

  const req = createRequire(import.meta.url);
  const reactDir = path.dirname(req.resolve("react/package.json"));
  const reactDomDir = path.dirname(req.resolve("react-dom/package.json"));

  await viteBuild({
    root: stageDir,
    publicDir,
    plugins: [react()],
    logLevel: "error",
    build: {
      outDir,
      emptyOutDir: true,
    },
    resolve: {
      alias: {
        react: reactDir,
        "react-dom": reactDomDir,
      },
      dedupe: ["react", "react-dom"],
    },
  });

  const server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    let filePath = path.join(outDir, pathname === "/" ? "index.html" : pathname);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      const pubFallback = path.join(publicDir, pathname);
      if (fs.existsSync(pubFallback) && !fs.statSync(pubFallback).isDirectory()) {
        filePath = pubFallback;
      } else {
        filePath = path.join(outDir, "index.html");
      }
    }
    res.setHeader("content-type", MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream");
    fs.createReadStream(filePath).on("error", () => { res.statusCode = 404; res.end("Not found"); }).pipe(res);
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    server,
    baseUrl,
    close: async () => {
      await new Promise((r) => server.close(() => r()));
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    },
  };
}

function makeRoutes(promisesHandler) {
  return [
    // Override env.mjs empty font stub so real app fonts render identically to desktop.
    ["**/fonts/*.woff2", (r) => {
      const fname = path.basename(new URL(r.request().url()).pathname);
      const fpath = path.join(PUBLIC_FONTS_DIR, fname);
      if (fs.existsSync(fpath)) {
        return r.fulfill({ status: 200, contentType: "font/woff2", body: fs.readFileSync(fpath) });
      }
      return r.continue();
    }],
    [/\/__vibesquad\/timeline-promises(?:\?|$)/, promisesHandler],
  ];
}

async function readTransform(page) {
  return page.evaluate(() => {
    const vp = document.querySelector("[data-testid='pv-map-viewport']");
    return {
      x: Number(vp?.getAttribute("data-zoom-x") ?? "NaN"),
      y: Number(vp?.getAttribute("data-zoom-y") ?? "NaN"),
      scale: Number(vp?.getAttribute("data-zoom-scale") ?? "NaN"),
    };
  });
}

async function readSelection(page) {
  return page.evaluate(() => {
    const sel = window.getSelection?.();
    return { text: sel?.toString() ?? "", isCollapsed: sel ? sel.isCollapsed : true };
  });
}

async function sendTouch(cdp, type, points) {
  await cdp.send("Input.dispatchTouchEvent", {
    type,
    touchPoints: points.map((p, i) => ({
      x: Math.round(p.x * 10) / 10,
      y: Math.round(p.y * 10) / 10,
      id: p.id ?? i + 1,
      radiusX: 10,
      radiusY: 10,
      force: type === "touchEnd" ? 0 : 1,
    })),
  });
}

async function withHarness(t, fn) {
  await withBrowserSession(
    {
      signal: t.signal,
      chromium: pw.chromium,
      exe,
      ensure: null,
      serve: async () => ({
        baseUrl: sharedHarness.baseUrl,
        close: async () => {},
      }),
    },
    fn,
  );
}

before(async () => {
  if (!skip) sharedHarness = await buildAndServeHarness();
});

after(async () => {
  if (sharedHarness) await sharedHarness.close();
});

test("M4: phone Timeline defaults to Floor (ignoring legacy v1), reaches Donut/Map via Other views, and persists v2", { skip, timeout: 120_000 }, async (t) => {
  await withHarness(t, async ({ baseUrl, openPage }) => {
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
      initScript: `if (!sessionStorage.getItem("__ph_init")) { sessionStorage.setItem("__ph_init", "1"); localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "donut"); localStorage.removeItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}); }`,
      routeHandlers: makeRoutes((r) => r.fulfill({ json: payload })),
      url: `${baseUrl}/?project=vibesquad`,
    });
    await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 20_000 });
    assert.equal(await page.getByTestId("pv-switch-floor").getAttribute("aria-pressed"), "true");
    await page.getByTestId("pv-other-views-btn").click();
    await page.getByTestId("pv-other-views-menu").waitFor({ state: "visible" });
    await page.getByTestId("pv-switch-donut").click();
    await page.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await page.evaluate((k) => localStorage.getItem(k), PROMISE_VIEW_KEY_V2), "donut");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 20_000 });
    await context.close();
  });
});

test("fit at 390x844 and 360x640 with real fonts, no horizontal overflow, >=44px targets", { skip, timeout: 120_000 }, async (t) => {
  await withHarness(t, async ({ baseUrl, openPage }) => {
    for (const vp of [{ width: 390, height: 844 }, { width: 360, height: 640 }]) {
      const { page, context } = await openPage({
        contextOptions: { viewport: vp, hasTouch: true, isMobile: true, colorScheme: "dark" },
        initScript: `localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");`,
        routeHandlers: makeRoutes((r) => r.fulfill({ json: payload })),
        url: `${baseUrl}/?project=vibesquad`,
      });

      await page.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.evaluate(() => document.fonts?.ready);
      await page.waitForTimeout(200);

      const loadedFonts = await page.evaluate(() =>
        [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replace(/['"]/g, "")),
      );
      assert.ok(loadedFonts.includes("Plus Jakarta Sans"), `Expected Plus Jakarta Sans loaded, got ${JSON.stringify(loadedFonts)}`);
      assert.ok(loadedFonts.includes("DotGothic16"), `Expected DotGothic16 loaded, got ${JSON.stringify(loadedFonts)}`);

      const metrics = await page.evaluate(() => {
        const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        const scroller = document.querySelector("[data-testid='pv-phone-donut-scroll']");
        const scOverflowX = scroller ? scroller.scrollWidth - scroller.clientWidth : 999;
        const svgRect = document.querySelector(".pv-phone-donut-box .pv-donut-svg")?.getBoundingClientRect();
        const previewCard = document.querySelector("[data-testid='pv-phone-preview-card']");
        const previewRect = previewCard?.querySelector(".pv-phone-preview-media img")?.getBoundingClientRect();
        const tabs = document.querySelector("[data-testid='harness-bottom-tabs']")?.getBoundingClientRect();
        const center = document.querySelector("[data-testid='pv-donut-center']");
        const centerSize = center ? parseFloat(getComputedStyle(center.querySelector(".pv-kpi-big")).fontSize) : 0;
        const btns = [...document.querySelectorAll(".pv-phone-bar button, .pv-phone-bar select, .pv-phone-open-btn, .pv-phone-part-chip")];
        const smallBtns = btns
          .map((el) => ({ txt: el.textContent?.trim().slice(0, 20), h: el.getBoundingClientRect().height, w: el.getBoundingClientRect().width }))
          .filter((b) => b.h < 43.5 || b.w < 43.5);
        return {
          docOverflow,
          scOverflowX,
          svgVisible: Boolean(svgRect && svgRect.width > 120 && svgRect.height > 120 && svgRect.left >= 0 && svgRect.right <= window.innerWidth),
          previewVisible: Boolean(previewRect && previewRect.width > 150 && previewRect.height > 80 && previewRect.left >= 0 && previewRect.right <= window.innerWidth),
          previewBottom: previewRect?.bottom ?? 9999,
          tabsTop: tabs?.top ?? window.innerHeight,
          centerSize,
          smallBtns,
        };
      });

      assert.ok(metrics.docOverflow <= 1, `Horizontal doc overflow ${metrics.docOverflow}px at ${vp.width}x${vp.height}`);
      assert.ok(metrics.scOverflowX <= 1, `Donut horizontal overflow ${metrics.scOverflowX}px at ${vp.width}x${vp.height}`);
      assert.equal(metrics.svgVisible, true, `Donut SVG cut off at ${vp.width}x${vp.height}`);
      assert.equal(metrics.previewVisible, true, `Donut preview picture cut off at ${vp.width}x${vp.height}`);
      assert.ok(metrics.centerSize >= 14, `Donut center KPI too small (${metrics.centerSize}px) at ${vp.width}x${vp.height}`);
      assert.equal(metrics.smallBtns.length, 0, `Tap targets < 44px at ${vp.width}x${vp.height}: ${JSON.stringify(metrics.smallBtns)}`);

      if (vp.width === 390 && vp.height === 844) {
        assert.ok(metrics.previewBottom <= metrics.tabsTop, `Preview overlaps bottom tabs on 390x844 (${metrics.previewBottom} > ${metrics.tabsTop})`);
        if (SHOTS_OUT) await page.screenshot({ path: path.join(SHOTS_OUT, "phone-donut-390x844.png") });
      } else if (SHOTS_OUT) {
        await page.screenshot({ path: path.join(SHOTS_OUT, "phone-donut-360x640.png") });
      }

      // Donut open-part sheet preserves scroll position and stays above bottom tab bar
      await page.getByTestId("pv-donut-label-wireframe").scrollIntoViewIfNeeded();
      const scrollBefore = await page.evaluate(() => document.querySelector("[data-testid='pv-phone-donut-scroll']")?.scrollTop ?? 0);
      assert.ok(scrollBefore > 50, `Expected scrolled Donut, got ${scrollBefore}`);
      await page.getByTestId("pv-donut-label-wireframe").click();
      await page.getByTestId("pv-donut-drawer").waitFor({ state: "visible" });
      const sheetBox = await page.getByTestId("pv-donut-drawer").boundingBox();
      const tabsBox = await page.getByTestId("harness-bottom-tabs").boundingBox();
      assert.ok(sheetBox.y + sheetBox.height <= tabsBox.y + 1, "Donut sheet must not cover bottom tab bar");
      await page.getByTestId("pv-detail-close").click();
      await page.getByTestId("pv-donut-drawer").waitFor({ state: "hidden" });
      const scrollAfter = await page.evaluate(() => document.querySelector("[data-testid='pv-phone-donut-scroll']")?.scrollTop ?? -1);
      assert.equal(scrollAfter, scrollBefore, "Closing Donut part sheet must restore scroll position");

      await context.close();
    }
  });
});

test("Map opens readable on work in progress and keeps text >= 11px without Full view", { skip, timeout: 120_000 }, async (t) => {
  await withHarness(t, async ({ baseUrl, openPage }) => {
    for (const vp of [{ width: 390, height: 844 }, { width: 360, height: 640 }]) {
      const { page, context } = await openPage({
        contextOptions: { viewport: vp, hasTouch: true, isMobile: true, colorScheme: "dark" },
        initScript: `localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`,
        routeHandlers: makeRoutes((r) => r.fulfill({ json: payload })),
        url: `${baseUrl}/?project=vibesquad`,
      });

      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.evaluate(() => document.fonts?.ready);
      await page.waitForTimeout(220);

      const initial = await page.evaluate(() => {
        const vpEl = document.querySelector("[data-testid='pv-map-viewport']");
        const vpRect = vpEl?.getBoundingClientRect();
        const scale = Number(vpEl?.getAttribute("data-zoom-scale") ?? "0");
        const nameEl = document.querySelector("[data-testid='pv-map-part-timeline'] .pv-part-name");
        const renderedFontPx = nameEl ? parseFloat(getComputedStyle(nameEl).fontSize) * scale : 0;
        const cardRect = document.querySelector("[data-testid='pv-map-part-timeline'] [data-pv-part-card]")?.getBoundingClientRect();
        const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        const ctrlBtns = [...document.querySelectorAll("[data-testid='pv-map-controls'] button")];
        const smallCtrls = ctrlBtns.filter((b) => {
          const r = b.getBoundingClientRect();
          return r.width < 43.5 || r.height < 43.5;
        }).length;
        const tabs = document.querySelector("[data-testid='harness-bottom-tabs']")?.getBoundingClientRect();
        const ctrlsBox = document.querySelector("[data-testid='pv-map-controls']")?.getBoundingClientRect();
        const fitBtnCount = document.querySelectorAll("[data-testid='pv-map-fit']").length;
        const linesVisible = getComputedStyle(document.querySelector(".pv-map-lines")).display !== "none";
        return {
          scale,
          renderedFontPx,
          docOverflow,
          smallCtrls,
          ctrlsAboveTabs: Boolean(ctrlsBox && tabs && ctrlsBox.bottom <= tabs.top + 1),
          fitBtnCount,
          linesVisible,
          workingCardVisible: Boolean(
            vpRect && cardRect &&
            cardRect.left >= vpRect.left - 4 &&
            cardRect.right <= vpRect.right + 4 &&
            cardRect.top >= vpRect.top - 4 &&
            cardRect.bottom <= vpRect.bottom + 4,
          ),
        };
      });

      assert.ok(initial.renderedFontPx >= 12, `Part names must render >= 12px on open at ${vp.width}x${vp.height}, got ${initial.renderedFontPx.toFixed(1)}px (scale=${initial.scale})`);
      assert.equal(initial.workingCardVisible, true, `Working part card (Timeline) must be visible on initial open at ${vp.width}x${vp.height}`);
      assert.ok(initial.docOverflow <= 1, `Horizontal overflow ${initial.docOverflow}px at ${vp.width}x${vp.height}`);
      assert.equal(initial.smallCtrls, 0, "Map zoom controls must be >= 44x44px");
      assert.equal(initial.ctrlsAboveTabs, true, "Map zoom controls must stay above bottom tab bar");
      assert.equal(initial.fitBtnCount, 0, "Full view button should be hidden on phone so text never shrinks unreadable");
      assert.equal(initial.linesVisible, true, "Map connector lines must be visible");

      if (SHOTS_OUT) {
        await page.screenshot({ path: path.join(SHOTS_OUT, `phone-map-${vp.width}x${vp.height}.png`) });
      }

      // Zooming out clamps to a readable floor (text stays >= 11px)
      await page.getByTestId("pv-map-zoom-out").click();
      await page.waitForTimeout(260);
      const zoomedOut = await page.evaluate(() => {
        const vpEl = document.querySelector("[data-testid='pv-map-viewport']");
        const scale = Number(vpEl?.getAttribute("data-zoom-scale") ?? "0");
        const nameEl = document.querySelector("[data-testid='pv-map-part-timeline'] .pv-part-name");
        const statusEl = document.querySelector("[data-testid='pv-map-part-timeline'] .pv-part-status");
        return {
          scale,
          namePx: nameEl ? parseFloat(getComputedStyle(nameEl).fontSize) * scale : 0,
          statusPx: statusEl ? parseFloat(getComputedStyle(statusEl).fontSize) * scale : 0,
        };
      });
      assert.ok(zoomedOut.namePx >= 11, `Part names must stay >= 11px at min zoom on ${vp.width}x${vp.height}, got ${zoomedOut.namePx.toFixed(1)}px (scale=${zoomedOut.scale})`);
      assert.ok(zoomedOut.statusPx >= 11, `Part status must stay >= 11px at min zoom on ${vp.width}x${vp.height}, got ${zoomedOut.statusPx.toFixed(1)}px (scale=${zoomedOut.scale})`);

      await context.close();
    }
  });
});

test("one-finger drag pans without re-render per move or selecting text", { skip, timeout: 120_000 }, async (t) => {
  await withHarness(t, async ({ baseUrl, openPage }) => {
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`,
      routeHandlers: makeRoutes((r) => r.fulfill({ json: payload })),
      url: `${baseUrl}/?project=vibesquad`,
    });
    const cdp = await context.newCDPSession(page);

    await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
    await page.evaluate(() => document.fonts?.ready);
    await page.waitForTimeout(200);
    const vpBox = await page.getByTestId("pv-map-viewport").boundingBox();
    const txBefore = await readTransform(page);

    await page.evaluate(() => {
      window.__pvMutations = 0;
      const root = document.querySelector("[data-testid='pv-map-viewport']");
      const obs = new MutationObserver(() => { window.__pvMutations += 1; });
      if (root) obs.observe(root, { childList: true, subtree: true });
      window.__pvObs = obs;
    });

    const sx = vpBox.x + vpBox.width * 0.7;
    const sy = vpBox.y + vpBox.height * 0.5;
    await sendTouch(cdp, "touchStart", [{ id: 1, x: sx, y: sy }]);
    for (let step = 1; step <= 6; step += 1) {
      await sendTouch(cdp, "touchMove", [{ id: 1, x: sx - step * 18, y: sy - step * 10 }]);
    }
    await sendTouch(cdp, "touchEnd", []);
    await page.waitForTimeout(100);

    const txAfter = await readTransform(page);
    const mutations = await page.evaluate(() => {
      window.__pvObs?.disconnect();
      return window.__pvMutations ?? 0;
    });
    const sel = await readSelection(page);

    assert.ok(txAfter.x < txBefore.x - 40, `Expected pan left (${txBefore.x} -> ${txAfter.x})`);
    assert.ok(txAfter.y < txBefore.y - 20, `Expected pan up (${txBefore.y} -> ${txAfter.y})`);
    assert.equal(mutations, 0, `1-finger drag must not re-render/mutate Map DOM (${mutations})`);
    assert.equal(sel.isCollapsed, true, `Drag must not select text, got "${sel.text}"`);
    assert.equal(await page.getByTestId("pv-map-drawer").count(), 0, "Drag must not open a part");

    await context.close();
  });
});

test("two-finger pinch keeps focal point and handles mid-drag 2nd finger, lift, cancel, rotation", { skip, timeout: 120_000 }, async (t) => {
  await withHarness(t, async ({ baseUrl, openPage }) => {
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`,
      routeHandlers: makeRoutes((r) => r.fulfill({ json: payload })),
      url: `${baseUrl}/?project=vibesquad`,
    });
    const cdp = await context.newCDPSession(page);

    await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
    await page.evaluate(() => document.fonts?.ready);
    await page.waitForTimeout(200);
    const vpBox = await page.getByTestId("pv-map-viewport").boundingBox();

    const flushFrames = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    // Off-center focal point pinch with moving midpoint starting from readable scale 1.0
    const focalScreenX = vpBox.x + vpBox.width * 0.58;
    const focalScreenY = vpBox.y + vpBox.height * 0.46;
    const endMidScreenX = focalScreenX - 24;
    const endMidScreenY = focalScreenY + 18;
    const focalLocalX = focalScreenX - vpBox.x;
    const focalLocalY = focalScreenY - vpBox.y;
    const endMidLocalX = endMidScreenX - vpBox.x;
    const endMidLocalY = endMidScreenY - vpBox.y;
    const txBefore = await readTransform(page);
    const cxBefore = (focalLocalX - txBefore.x) / txBefore.scale;
    const cyBefore = (focalLocalY - txBefore.y) / txBefore.scale;

    await sendTouch(cdp, "touchStart", [
      { id: 10, x: focalScreenX - 30, y: focalScreenY },
      { id: 11, x: focalScreenX + 30, y: focalScreenY },
    ]);
    for (let step = 1; step <= 5; step += 1) {
      const half = 30 + step * 10; // 60px -> 160px
      const mx = focalScreenX + ((endMidScreenX - focalScreenX) * step) / 5;
      const my = focalScreenY + ((endMidScreenY - focalScreenY) * step) / 5;
      await sendTouch(cdp, "touchMove", [
        { id: 10, x: mx - half, y: my },
        { id: 11, x: mx + half, y: my },
      ]);
    }
    // Content point under the ending midpoint must match the content point under the starting midpoint.
    await flushFrames();
    const txBeforeLift = await readTransform(page);
    const cxAfter = (endMidLocalX - txBeforeLift.x) / txBeforeLift.scale;
    const cyAfter = (endMidLocalY - txBeforeLift.y) / txBeforeLift.scale;
    assert.ok(
      txBeforeLift.scale > txBefore.scale * 1.4,
      `Pinch should zoom in (${txBefore.scale} -> ${txBeforeLift.scale})`,
    );
    assert.ok(
      Math.abs(cxAfter - cxBefore) <= 2 && Math.abs(cyAfter - cyBefore) <= 2,
      `Content point under pinch midpoint drifted: expected (${cxBefore.toFixed(2)}, ${cyBefore.toFixed(2)}), got (${cxAfter.toFixed(2)}, ${cyAfter.toFixed(2)}); txBefore=${JSON.stringify(txBefore)} txAfter=${JSON.stringify(txBeforeLift)}`,
    );

    // Lifting one finger mid-pinch must not jump.
    await sendTouch(cdp, "touchEnd", [{ id: 10, x: endMidScreenX - 80, y: endMidScreenY }]);
    await flushFrames();
    const txAfterLift = await readTransform(page);
    assert.equal(txAfterLift.x, txBeforeLift.x, "Lifting one finger must not jump X");
    assert.equal(txAfterLift.y, txBeforeLift.y, "Lifting one finger must not jump Y");
    assert.equal(txAfterLift.scale, txBeforeLift.scale, "Lifting one finger must not jump scale");
    await sendTouch(cdp, "touchEnd", [{ id: 11, x: endMidScreenX + 80, y: endMidScreenY }]);
    await flushFrames();
    assert.equal((await readSelection(page)).isCollapsed, true, "Pinch must not select text");

    // Three-finger pinch: keep initial pair (101, 102), ignore 3rd finger (103), and lifting 101 must not jump to (102, 104).
    const mx3 = vpBox.x + vpBox.width * 0.5;
    const my3 = vpBox.y + vpBox.height * 0.5;
    await sendTouch(cdp, "touchStart", [
      { id: 101, x: mx3 - 40, y: my3 },
      { id: 102, x: mx3 + 40, y: my3 },
    ]);
    await sendTouch(cdp, "touchMove", [
      { id: 101, x: mx3 - 55, y: my3 },
      { id: 102, x: mx3 + 55, y: my3 },
    ]);
    await flushFrames();
    const txPinch2 = await readTransform(page);
    // Add 3rd finger far away and move it -> transform must stay identical.
    await sendTouch(cdp, "touchStart", [
      { id: 101, x: mx3 - 55, y: my3 },
      { id: 102, x: mx3 + 55, y: my3 },
      { id: 103, x: mx3 + 120, y: my3 + 140 },
    ]);
    await sendTouch(cdp, "touchMove", [
      { id: 103, x: mx3 + 20, y: my3 + 90 },
    ]);
    await flushFrames();
    const txAfter3rdMove = await readTransform(page);
    assert.deepEqual(txAfter3rdMove, txPinch2, "Moving a 3rd finger must not affect locked 2-finger pinch");
    // Lift 3rd finger -> locked pair (101, 102) keeps pinching cleanly.
    await sendTouch(cdp, "touchEnd", [{ id: 103, x: mx3 + 20, y: my3 + 90 }]);
    await sendTouch(cdp, "touchMove", [
      { id: 101, x: mx3 - 45, y: my3 },
      { id: 102, x: mx3 + 45, y: my3 },
    ]);
    await flushFrames();
    const txAfter3rdLift = await readTransform(page);
    assert.ok(
      txAfter3rdLift.scale < txPinch2.scale,
      `Locked pair should keep pinching after 3rd finger lifts (${JSON.stringify(txPinch2)} -> ${JSON.stringify(txAfter3rdLift)})`,
    );
    // Add 3rd finger again, then lift one of the locked pair (101) -> moving 102 & 104 must NOT jump to (102, 104).
    await sendTouch(cdp, "touchStart", [
      { id: 101, x: mx3 - 45, y: my3 },
      { id: 102, x: mx3 + 45, y: my3 },
      { id: 104, x: mx3 + 120, y: my3 + 150 },
    ]);
    await sendTouch(cdp, "touchEnd", [{ id: 101, x: mx3 - 45, y: my3 }]);
    await sendTouch(cdp, "touchMove", [
      { id: 102, x: mx3 + 90, y: my3 - 40 },
      { id: 104, x: mx3 + 150, y: my3 + 190 },
    ]);
    await flushFrames();
    const txAfterLockedLift = await readTransform(page);
    assert.deepEqual(
      txAfterLockedLift,
      txAfter3rdLift,
      `Lifting one of three fingers jumped pinch to a different pair (${JSON.stringify(txAfter3rdLift)} -> ${JSON.stringify(txAfterLockedLift)})`,
    );
    await sendTouch(cdp, "touchEnd", [
      { id: 102, x: mx3 + 90, y: my3 - 40 },
      { id: 104, x: mx3 + 150, y: my3 + 190 },
    ]);
    await flushFrames();

    // Second finger arrives mid-drag, then first finger lifts mid-pinch
    const txCombo0 = await readTransform(page);
    await sendTouch(cdp, "touchStart", [{ id: 20, x: vpBox.x + 150, y: vpBox.y + 200 }]);
    await sendTouch(cdp, "touchMove", [{ id: 20, x: vpBox.x + 130, y: vpBox.y + 200 }]);
    await sendTouch(cdp, "touchStart", [
      { id: 20, x: vpBox.x + 130, y: vpBox.y + 200 },
      { id: 21, x: vpBox.x + 250, y: vpBox.y + 200 },
    ]);
    await sendTouch(cdp, "touchMove", [
      { id: 20, x: vpBox.x + 160, y: vpBox.y + 200 },
      { id: 21, x: vpBox.x + 220, y: vpBox.y + 200 },
    ]);
    await sendTouch(cdp, "touchEnd", [{ id: 21, x: vpBox.x + 220, y: vpBox.y + 200 }]);
    await sendTouch(cdp, "touchMove", [{ id: 21, x: vpBox.x + 250, y: vpBox.y + 220 }]);
    await sendTouch(cdp, "touchEnd", []);
    await page.waitForTimeout(80);
    const txCombo1 = await readTransform(page);
    assert.ok(Number.isFinite(txCombo1.x) && Number.isFinite(txCombo1.scale), "Combo gesture produced NaN");
    assert.notEqual(txCombo1.scale, txCombo0.scale, "Second finger mid-drag should pinch");
    assert.equal(await page.getByTestId("pv-map-drawer").count(), 0, "Lifting a finger must not open a part");

    // Pointer cancel mid-drag
    await sendTouch(cdp, "touchStart", [{ id: 30, x: vpBox.x + 190, y: vpBox.y + 240 }]);
    await sendTouch(cdp, "touchMove", [{ id: 30, x: vpBox.x + 170, y: vpBox.y + 240 }]);
    await sendTouch(cdp, "touchCancel", []);
    await page.waitForTimeout(80);
    assert.equal(await page.getByTestId("pv-map-drawer").count(), 0, "touchCancel must not open a part");

    // Rotation portrait -> landscape -> portrait
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForTimeout(220);
    const rotVisible = await page.evaluate(() => {
      const vp = document.querySelector("[data-testid='pv-map-viewport']")?.getBoundingClientRect();
      const canvas = document.querySelector(".pv-map-canvas")?.getBoundingClientRect();
      return Boolean(vp && canvas && canvas.right > vp.left + 20 && canvas.left < vp.right - 20 && canvas.bottom > vp.top + 20 && canvas.top < vp.bottom - 20);
    });
    assert.equal(rotVisible, true, "Map must stay visible and refitted after rotation");

    await context.close();
  });
});

test("tap vs drag, no text selected, open a part and return to exact place", { skip, timeout: 120_000 }, async (t) => {
  await withHarness(t, async ({ baseUrl, openPage }) => {
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`,
      routeHandlers: makeRoutes((r) => r.fulfill({ json: payload })),
      url: `${baseUrl}/?project=vibesquad`,
    });
    const cdp = await context.newCDPSession(page);

    await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
    await page.evaluate(() => document.fonts?.ready);
    await page.waitForTimeout(220);

    // Drag starting directly on a part button MUST NOT open it or select text
    const partBox = await page.getByTestId("pv-map-part-timeline").boundingBox();
    assert.ok(partBox, "Timeline part button must be visible on initial open");
    const tx0 = await readTransform(page);
    await sendTouch(cdp, "touchStart", [{ id: 40, x: partBox.x + partBox.width * 0.4, y: partBox.y + partBox.height * 0.5 }]);
    await sendTouch(cdp, "touchMove", [{ id: 40, x: partBox.x + partBox.width * 0.4 - 36, y: partBox.y + partBox.height * 0.5 }]);
    await sendTouch(cdp, "touchEnd", []);
    await page.waitForTimeout(180);
    assert.equal(await page.getByTestId("pv-map-drawer").count(), 0, "Dragging across a part button must NOT open it");
    assert.equal((await readSelection(page)).isCollapsed, true, "Dragging on a part must not select text");
    const txAfterDrag = await readTransform(page);
    assert.notEqual(txAfterDrag.x, tx0.x, "Dragging on a part button should pan the map");

    // Clean tap on the part opens the sheet with pieces, done state, worker, and NO selected text
    const partBox2 = await page.getByTestId("pv-map-part-timeline").boundingBox();
    const txBeforeTap = await readTransform(page);
    await sendTouch(cdp, "touchStart", [{ id: 41, x: partBox2.x + partBox2.width * 0.4, y: partBox2.y + partBox2.height * 0.5 }]);
    await sendTouch(cdp, "touchEnd", []);
    await page.getByTestId("pv-map-drawer").waitFor({ state: "visible", timeout: 5_000 });
    await page.waitForTimeout(150);

    const drawerCheck = await page.evaluate(() => {
      const sel = window.getSelection?.();
      const ratio = document.querySelector(".pv-detail-ratio");
      const ratioStyle = ratio ? getComputedStyle(ratio) : null;
      const closeRect = document.querySelector("[data-testid='pv-detail-close']")?.getBoundingClientRect();
      const stateEl = document.querySelector(".pv-detail-state");
      const textRects = [];
      if (stateEl) {
        const range = document.createRange();
        for (const child of stateEl.childNodes) {
          range.selectNodeContents(child);
          for (const r of range.getClientRects()) {
            if (r.width > 0 && r.height > 0) textRects.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
          }
        }
      }
      const stateOverlapsClose = Boolean(
        closeRect &&
        textRects.some((r) => r.right > closeRect.left + 1 && r.top < closeRect.bottom - 1 && r.bottom > closeRect.top + 1),
      );
      return {
        text: document.querySelector("[data-testid='pv-detail']")?.innerText ?? "",
        selectedText: sel?.toString() ?? "",
        isCollapsed: sel ? sel.isCollapsed : true,
        sheetUserSelect: ratioStyle?.userSelect ?? "none",
        closeW: closeRect?.width ?? 0,
        closeH: closeRect?.height ?? 0,
        stateOverlapsClose,
      };
    });
    assert.match(drawerCheck.text, /Timeline/);
    assert.match(drawerCheck.text, /2 of 3 pieces done/);
    assert.match(drawerCheck.text, /Hub UI builder/);
    assert.match(drawerCheck.text, /Rows open to their pieces/);
    assert.equal(drawerCheck.isCollapsed, true, `Opening part must not leave selected text, got "${drawerCheck.selectedText}"`);
    assert.notEqual(drawerCheck.sheetUserSelect, "none", "Text inside opened sheet must stay selectable");
    assert.ok(drawerCheck.closeW >= 44 && drawerCheck.closeH >= 44, "Close button must be >= 44x44px");
    assert.equal(drawerCheck.stateOverlapsClose, false, "State/ratio line must not overlap close button");

    if (SHOTS_OUT) await page.screenshot({ path: path.join(SHOTS_OUT, "phone-open-part-390x844.png") });

    // Closing returns to the exact same Map transform
    await page.getByTestId("pv-detail-close").click();
    await page.getByTestId("pv-map-drawer").waitFor({ state: "hidden" });
    const txAfterClose = await readTransform(page);
    assert.equal(txAfterClose.x, txBeforeTap.x, "Closing sheet must return to exact same X");
    assert.equal(txAfterClose.y, txBeforeTap.y, "Closing sheet must return to exact same Y");
    assert.equal(txAfterClose.scale, txBeforeTap.scale, "Closing sheet must return to exact same scale");

    await context.close();
  });
});

test("two promises switch cleanly and keyboard/reduced motion work", { skip, timeout: 120_000 }, async (t) => {
  await withHarness(t, async ({ baseUrl, openPage }) => {
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: "reduce", colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`,
      routeHandlers: makeRoutes((r) => r.fulfill({ json: payload })),
      url: `${baseUrl}/?project=vibesquad`,
    });

    await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForTimeout(200);

    // Switch to android-app (no working parts) -> opens readable at promise card start
    const picker = page.getByTestId("pv-phone-promise-select");
    await picker.selectOption("android-app");
    await page.waitForTimeout(220);

    const switched = await page.evaluate(() => {
      const vpRect = document.querySelector("[data-testid='pv-map-viewport']")?.getBoundingClientRect();
      const cardRect = document.querySelector("[data-pv-promise-card]")?.getBoundingClientRect();
      const scale = Number(document.querySelector("[data-testid='pv-map-viewport']")?.getAttribute("data-zoom-scale") ?? "0");
      return {
        text: document.querySelector("[data-testid='pv-map-view']")?.innerText ?? "",
        count: document.querySelector("[data-testid='pv-promise-count']")?.innerText ?? "",
        scale,
        cardVisible: Boolean(
          vpRect && cardRect &&
          cardRect.left >= vpRect.left - 4 &&
          cardRect.right <= vpRect.right + 4 &&
          cardRect.top >= vpRect.top - 4 &&
          cardRect.bottom <= vpRect.bottom + 4,
        ),
      };
    });
    assert.match(switched.text, /The Android app works/);
    assert.match(switched.count, /0 of 10/);
    assert.ok(switched.scale >= 0.95, `Promise without active work should still open readable (>=0.95), got ${switched.scale}`);
    assert.equal(switched.cardVisible, true, "Promise with no active work must open positioned on promise card start");

    // Keyboard zoom & reset + reduced motion transitionDuration === 0s
    await page.getByTestId("pv-map-viewport").focus();
    const tx0 = await readTransform(page);
    await page.keyboard.press("+");
    await page.waitForTimeout(100);
    const txPlus = await readTransform(page);
    const transitionDur = await page.evaluate(() => getComputedStyle(document.querySelector("[data-testid='pv-map-panzoom-layer']")).transitionDuration);
    assert.ok(transitionDur === "0s" || transitionDur === "0ms", `Expected 0s transition under reduced motion, got ${transitionDur}`);
    assert.ok(txPlus.scale > tx0.scale, "Keyboard + must zoom in");

    await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(60);
    const txPan = await readTransform(page);
    assert.ok(txPan.x < txPlus.x, "ArrowRight must pan map");

    await page.keyboard.press("0");
    await page.waitForTimeout(100);
    const txFit = await readTransform(page);
    assert.ok(txFit.scale < tx0.scale, "Keyboard 0 must reset to full view");

    await context.close();
  });
});

test("loading, empty, and failed-to-load states read plainly with >=44px retry", { skip, timeout: 120_000 }, async (t) => {
  await withHarness(t, async ({ baseUrl, openPage }) => {
    // Empty
    const { page: emptyPage, context: emptyCtx } = await openPage({
      contextOptions: { viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
      initScript: `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");`,
      routeHandlers: makeRoutes((r) => r.fulfill({ json: { promises: [] } })),
      url: `${baseUrl}/?project=vibesquad`,
    });
    await emptyPage.getByTestId("pv-empty").waitFor({ state: "visible", timeout: 15_000 });
    assert.match(await emptyPage.getByTestId("pv-empty").innerText(), /No promises yet/i);
    assert.ok((await emptyPage.getByRole("button", { name: "Refresh" }).boundingBox()).height >= 44);
    await emptyCtx.close();

    // Loading
    let releaseLoad;
    const loadGate = new Promise((res) => { releaseLoad = res; });
    const { page: loadPage, context: loadCtx } = await openPage({
      contextOptions: { viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
      initScript: `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");`,
      routeHandlers: makeRoutes(async (r) => { await loadGate; await r.fulfill({ json: payload }); }),
      url: `${baseUrl}/?project=vibesquad`,
    });
    await loadPage.getByTestId("pv-loading").waitFor({ state: "visible", timeout: 15_000 });
    assert.match(await loadPage.getByTestId("pv-loading").innerText(), /Loading timeline/i);
    releaseLoad();
    await loadPage.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 15_000 });
    await loadCtx.close();

    // Failed to load + Retry recovery
    let errCalls = 0;
    const { page: errPage, context: errCtx } = await openPage({
      contextOptions: { viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
      initScript: `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");`,
      routeHandlers: makeRoutes((r) => {
        errCalls += 1;
        if (errCalls === 1) return r.fulfill({ status: 500, json: { error: "down" } });
        return r.fulfill({ json: payload });
      }),
      url: `${baseUrl}/?project=vibesquad`,
    });
    await errPage.getByTestId("pv-error").waitFor({ state: "visible", timeout: 15_000 });
    assert.match(await errPage.getByTestId("pv-error").innerText(), /Could not load promises/i);
    const retryBox = await errPage.getByRole("button", { name: "Retry" }).boundingBox();
    assert.ok(retryBox.height >= 44, "Retry button must be >= 44px tall");
    await errPage.getByRole("button", { name: "Retry" }).click();
    await errPage.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 15_000 });
    await errCtx.close();
  });
});

test("refresh removing opened part closes sheet and clears flags on Map and Donut", { skip, timeout: 120_000 }, async (t) => {
  await withHarness(t, async ({ baseUrl, openPage }) => {
    const uiParts = payload.promises[0].parts;
    assert.ok(uiParts.length >= 2);
    const nonFirstPart = uiParts.find((p) => p.id === "wireframe") ?? uiParts[1];
    assert.notEqual(nonFirstPart.id, uiParts[0].id, "Test needs a part other than parts[0]");
    const withoutPartPayload = {
      promises: [
        {
          ...payload.promises[0],
          updatedAt: "2026-12-25T13:05:00Z",
          parts: uiParts.filter((p) => p.id !== nonFirstPart.id),
        },
        payload.promises[1],
      ],
    };

    const triggerRefresh = async (page) => {
      await page.evaluate(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    };

    // Map: opening nonFirstPart, removing it on refresh clears flags and must NOT reopen when it returns.
    let current = payload;
    const { page: mapPage, context: mapCtx } = await openPage({
      contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`,
      routeHandlers: makeRoutes((r) => r.fulfill({ json: current })),
      url: `${baseUrl}/?project=vibesquad`,
    });
    await mapPage.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
    await mapPage.getByTestId(`pv-map-part-${nonFirstPart.id}`).click();
    await mapPage.getByTestId("pv-map-drawer").waitFor({ state: "visible" });
    assert.equal(await mapPage.getByTestId("promise-view").getAttribute("data-owns-escape"), "detail");

    current = withoutPartPayload;
    await triggerRefresh(mapPage);
    await mapPage.getByTestId(`pv-map-part-${nonFirstPart.id}`).waitFor({ state: "detached", timeout: 10_000 });
    assert.equal(await mapPage.getByTestId("pv-map-drawer").count(), 0, "Map drawer must close when part disappears");
    assert.equal(await mapPage.getByTestId("promise-view").getAttribute("data-owns-escape"), null, "data-owns-escape must clear when part disappears");
    assert.equal(await mapPage.getByTestId("pv-map-view").getAttribute("data-owns-escape"), null, "Map data-owns-escape must clear when part disappears");

    current = payload;
    await triggerRefresh(mapPage);
    await mapPage.getByTestId(`pv-map-part-${nonFirstPart.id}`).waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await mapPage.getByTestId("pv-map-drawer").count(), 0, "Map drawer must NOT reopen by itself when part returns");
    assert.equal(await mapPage.getByTestId("promise-view").getAttribute("data-owns-escape"), null, "data-owns-escape must stay cleared when part returns");
    await mapCtx.close();

    // Donut: opening nonFirstPart, removing it on refresh must close sheet instead of falling back to parts[0].
    current = payload;
    const { page: donutPage, context: donutCtx } = await openPage({
      contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "donut");`,
      routeHandlers: makeRoutes((r) => r.fulfill({ json: current })),
      url: `${baseUrl}/?project=vibesquad`,
    });
    await donutPage.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 20_000 });
    await donutPage.getByTestId(`pv-donut-label-${nonFirstPart.id}`).click();
    await donutPage.getByTestId("pv-donut-drawer").waitFor({ state: "visible" });
    assert.match(await donutPage.locator("#pv-donut-detail-heading").innerText(), new RegExp(nonFirstPart.title, "i"));

    current = withoutPartPayload;
    await triggerRefresh(donutPage);
    await donutPage.getByTestId(`pv-donut-label-${nonFirstPart.id}`).waitFor({ state: "detached", timeout: 10_000 });
    assert.equal(await donutPage.getByTestId("pv-donut-drawer").count(), 0, "Donut sheet must close instead of falling back to parts[0]");
    assert.equal(await donutPage.getByTestId("promise-view").getAttribute("data-owns-escape"), null, "Donut data-owns-escape must clear when part disappears");

    current = payload;
    await triggerRefresh(donutPage);
    await donutPage.getByTestId(`pv-donut-label-${nonFirstPart.id}`).waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await donutPage.getByTestId("pv-donut-drawer").count(), 0, "Donut sheet must NOT reopen when part returns");
    await donutCtx.close();
  });
});

test("Android Back closes open sheet and other closes leave no stray history entry; desktop untouched", { skip, timeout: 120_000 }, async (t) => {
  await withHarness(t, async ({ baseUrl, openPage }) => {
    const seedSentinels = async (page) => {
      await page.evaluate(() => {
        window.history.replaceState({ sentinel: "prior" }, "", window.location.href);
        window.history.pushState({ sentinel: "base" }, "", window.location.href);
      });
    };
    const assertNoStrayEntry = async (page, label) => {
      await page.waitForFunction(() => window.history.state?.sentinel === "base", null, { timeout: 5_000 });
      const stBase = await page.evaluate(() => window.history.state);
      assert.equal(stBase?.__vsPvPartSheet, undefined, `${label}: sheet marker must be gone after close`);
      await page.evaluate(() => new Promise((resolve) => {
        window.addEventListener("popstate", () => resolve(null), { once: true });
        window.history.back();
      }));
      const stPrior = await page.evaluate(() => window.history.state);
      assert.equal(stPrior?.sentinel, "prior", `${label}: expected single Back to reach prior page, got ${JSON.stringify(stPrior)}`);
    };

    const openPhone = async (mode) => openPage({
      contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, ${JSON.stringify(mode)});`,
      routeHandlers: makeRoutes((r) => r.fulfill({ json: payload })),
      url: `${baseUrl}/?project=vibesquad`,
    });

    // A) Map: system Back closes sheet without leaving Timeline
    {
      const { page, context } = await openPhone("map");
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await seedSentinels(page);
      await page.getByTestId("pv-map-part-timeline").click();
      await page.getByTestId("pv-map-drawer").waitFor({ state: "visible" });
      assert.ok(await page.evaluate(() => Boolean(window.history.state?.__vsPvPartSheet)), "Opening Map sheet must push a history entry");
      await page.evaluate(() => window.history.back());
      await page.getByTestId("pv-map-drawer").waitFor({ state: "hidden" });
      assert.equal(await page.getByTestId("pv-map-view").isVisible(), true, "Back must keep user on Map Timeline");
      await assertNoStrayEntry(page, "Map Back");
      await context.close();
    }

    // B) Donut: system Back closes sheet without leaving Timeline
    {
      const { page, context } = await openPhone("donut");
      await page.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 20_000 });
      await seedSentinels(page);
      await page.getByTestId("pv-donut-label-wireframe").click();
      await page.getByTestId("pv-donut-drawer").waitFor({ state: "visible" });
      assert.ok(await page.evaluate(() => Boolean(window.history.state?.__vsPvPartSheet)), "Opening Donut sheet must push a history entry");
      await page.evaluate(() => window.history.back());
      await page.getByTestId("pv-donut-drawer").waitFor({ state: "hidden" });
      assert.equal(await page.getByTestId("pv-donut-view").isVisible(), true, "Back must keep user on Donut Timeline");
      await assertNoStrayEntry(page, "Donut Back");
      await context.close();
    }

    // C) Close button leaves no stray entry
    {
      const { page, context } = await openPhone("map");
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await seedSentinels(page);
      await page.getByTestId("pv-map-part-timeline").click();
      await page.getByTestId("pv-map-drawer").waitFor({ state: "visible" });
      await page.getByTestId("pv-detail-close").click();
      await page.getByTestId("pv-map-drawer").waitFor({ state: "hidden" });
      await assertNoStrayEntry(page, "Close button");
      await context.close();
    }

    // D) Escape leaves no stray entry
    {
      const { page, context } = await openPhone("map");
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await seedSentinels(page);
      await page.getByTestId("pv-map-part-timeline").click();
      await page.getByTestId("pv-map-drawer").waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await page.getByTestId("pv-map-drawer").waitFor({ state: "hidden" });
      await assertNoStrayEntry(page, "Escape");
      await context.close();
    }

    // E) View switch (Map -> Donut) leaves no stray entry
    {
      const { page, context } = await openPhone("map");
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await seedSentinels(page);
      await page.getByTestId("pv-map-part-timeline").click();
      await page.getByTestId("pv-map-drawer").waitFor({ state: "visible" });
      await page.getByTestId("pv-other-views-btn").click();
      await page.getByTestId("pv-other-views-menu").waitFor({ state: "visible" });
      await page.getByTestId("pv-switch-donut").click();
      await page.getByTestId("pv-donut-view").waitFor({ state: "visible" });
      await assertNoStrayEntry(page, "View switch");
      await context.close();
    }

    // F) Unmount (switch to Chat tab) leaves no stray entry
    {
      const { page, context } = await openPhone("map");
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await seedSentinels(page);
      await page.getByTestId("pv-map-part-timeline").click();
      await page.getByTestId("pv-map-drawer").waitFor({ state: "visible" });
      await page.getByTestId("harness-tab-chat").click();
      await page.getByTestId("harness-chat-placeholder").waitFor({ state: "visible" });
      await assertNoStrayEntry(page, "Unmount");
      await context.close();
    }

    // G) Refresh removing opened part leaves no stray entry
    {
      let current = payload;
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
        initScript: `localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`,
        routeHandlers: makeRoutes((r) => r.fulfill({ json: current })),
        url: `${baseUrl}/?project=vibesquad`,
      });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await seedSentinels(page);
      await page.getByTestId("pv-map-part-timeline").click();
      await page.getByTestId("pv-map-drawer").waitFor({ state: "visible" });
      current = {
        promises: [
          { ...payload.promises[0], parts: payload.promises[0].parts.filter((p) => p.id !== "timeline") },
          payload.promises[1],
        ],
      };
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await page.getByTestId("pv-map-part-timeline").waitFor({ state: "detached", timeout: 10_000 });
      await assertNoStrayEntry(page, "Refresh removal");
      await context.close();
    }

    // H) Desktop Timeline history must not change
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
        initScript: `localStorage.setItem("vs.skin", "final-mock");`,
        routeHandlers: makeRoutes((r) => r.fulfill({ json: payload })),
        url: `${baseUrl}/?project=vibesquad&desktop=1`,
      });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.evaluate(() => {
        window.history.replaceState({ sentinel: "desktop-base" }, "", window.location.href);
      });
      const before = await page.evaluate(() => ({ len: window.history.length, state: window.history.state }));
      await page.getByTestId("pv-map-part-timeline").click();
      await page.getByTestId("pv-map-drawer").waitFor({ state: "visible" });
      const opened = await page.evaluate(() => ({ len: window.history.length, state: window.history.state }));
      assert.deepEqual(opened, before, "Desktop opening Map drawer must not touch history");
      await page.getByTestId("pv-detail-close").click();
      await page.getByTestId("pv-map-drawer").waitFor({ state: "hidden" });
      const closed = await page.evaluate(() => ({ len: window.history.length, state: window.history.state }));
      assert.deepEqual(closed, before, "Desktop closing Map drawer must not touch history");
      await context.close();
    }
  });
});
