import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build as viteBuild } from "vite";
import react from "@vitejs/plugin-react";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession, REPO_ROOT } from "../scripts/ui-overlap/env.mjs";
import { PROMISE_VIEW_KEY } from "../src/timelinePromiseLogic.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const SHOTS_OUT = process.env.PHONE_TIMELINE_SHOTS_DIR || "";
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
          working: p.id === "timeline" ? [{ agentId: "and-p3", title: "Android P3 builder" }] : [],
        })),
      },
    ],
  };
}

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

  // Mount PhoneTimeline inside PhoneCockpit's exact shell chrome (header + flex .phone-chat + bottom tab bar)
  fs.writeFileSync(
    entryTsx,
    `import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import ${JSON.stringify(path.join(srcDir, "styles.css"))};
import ${JSON.stringify(path.join(srcDir, "shellV2MockSkin.css"))};
import ${JSON.stringify(path.join(srcDir, "shellV2Cockpit.css"))};
import { PhoneTimeline } from ${JSON.stringify(path.join(srcDir, "ShellV2Timeline.tsx"))};

function Harness() {
  const [project, setProject] = useState<string | undefined>(() => {
    const p = new URLSearchParams(window.location.search).get("project");
    return p === "none" ? undefined : (p || "vibesquad");
  });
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
          <PhoneTimeline project={project} projectName="VibeSquad" onAskOverlord={() => { (window as any).__askedOverlord = true; }} />
        </div>
      </div>
      <nav className="shell-v2-phone-tabs" role="tablist" aria-label="Cockpit" data-testid="harness-bottom-tabs">
        <button type="button" role="tab" aria-selected="false">Chat</button>
        <button type="button" role="tab" aria-selected="true">Timeline</button>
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
      // Fallback to public/ for fonts or images not copied, else index.html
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

function makeBaseRoutes(promisesHandler) {
  return [
    [/\/__vibesquad\/timeline-promises(?:\?|$)/, promisesHandler],
  ];
}

test("PhoneTimeline: fit at 390x844 and 360x640, real CDP touch pan/pinch/tap/cancel/rotation, two promises, and states", { skip, timeout: 120_000 }, async (t) => {
  const payload = loadTwoPromisesPayload();
  let harness;

  await withBrowserSession(
    {
      signal: t.signal,
      chromium: pw.chromium,
      exe,
      ensure: null,
      serve: async () => {
        harness = await buildAndServeHarness();
        return harness;
      },
    },
    async ({ baseUrl, openPage }) => {
      try {
        // ── 1. Fit & overflow check at 390x844 and 360x640 (Donut + preview + Map + open part + bottom bar clearance) ──
        for (const vp of [{ width: 390, height: 844 }, { width: 360, height: 640 }]) {
          const { page, context } = await openPage({
            contextOptions: { viewport: vp, hasTouch: true, isMobile: true, colorScheme: "dark" },
            initScript: `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "donut");`,
            routeHandlers: makeBaseRoutes((r) => r.fulfill({ json: payload })),
            url: `${baseUrl}/?project=vibesquad`,
          });

          await page.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 20_000 });
          await page.evaluate(() => document.fonts?.ready);
          await page.waitForTimeout(200);

          const donutMetrics = await page.evaluate(() => {
            const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
            const scroller = document.querySelector("[data-testid='pv-phone-donut-scroll']");
            const scOverflowX = scroller ? scroller.scrollWidth - scroller.clientWidth : 999;
            const svg = document.querySelector(".pv-phone-donut-box .pv-donut-svg");
            const svgRect = svg?.getBoundingClientRect();
            const previewCard = document.querySelector("[data-testid='pv-phone-preview-card']");
            const previewImg = previewCard?.querySelector(".pv-phone-preview-media img");
            const previewRect = previewImg?.getBoundingClientRect();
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
              previewTop: previewRect?.top ?? 9999,
              previewBottom: previewRect?.bottom ?? 9999,
              tabsTop: tabs?.top ?? window.innerHeight,
              previewDisplay: previewCard?.querySelector(".pv-detail-media") ? getComputedStyle(previewCard.querySelector(".pv-detail-media")).display : "none",
              centerSize,
              smallBtns,
            };
          });

          assert.ok(donutMetrics.docOverflow <= 1, `Horizontal doc overflow ${donutMetrics.docOverflow}px at ${vp.width}x${vp.height}`);
          assert.ok(donutMetrics.scOverflowX <= 1, `Donut horizontal overflow ${donutMetrics.scOverflowX}px at ${vp.width}x${vp.height}`);
          assert.equal(donutMetrics.svgVisible, true, `Donut SVG cut off at ${vp.width}x${vp.height}`);
          assert.equal(donutMetrics.previewVisible, true, `Donut preview picture not visible/clipped at ${vp.width}x${vp.height} (display=${donutMetrics.previewDisplay})`);
          assert.notEqual(donutMetrics.previewDisplay, "none", `Preview media hidden at ${vp.width}x${vp.height}`);
          assert.ok(donutMetrics.centerSize >= 14, `Donut center KPI font too small (${donutMetrics.centerSize}px) at ${vp.width}x${vp.height}`);
          assert.equal(donutMetrics.smallBtns.length, 0, `Tap targets smaller than 44px at ${vp.width}x${vp.height}: ${JSON.stringify(donutMetrics.smallBtns)}`);

          if (vp.width === 390 && vp.height === 844) {
            assert.ok(
              donutMetrics.previewBottom <= donutMetrics.tabsTop,
              `On 390x844 both donut and preview must fit above bottom tab bar (previewBottom=${donutMetrics.previewBottom}, tabsTop=${donutMetrics.tabsTop})`,
            );
            if (SHOTS_OUT) await page.screenshot({ path: path.join(SHOTS_OUT, "phone-donut-390x844.png") });
          } else if (SHOTS_OUT) {
            await page.screenshot({ path: path.join(SHOTS_OUT, "phone-donut-360x640.png") });
          }

          // Donut scroll preservation when opening & closing a part sheet
          await page.getByTestId("pv-donut-label-wireframe").scrollIntoViewIfNeeded();
          const scrollBefore = await page.evaluate(() => document.querySelector("[data-testid='pv-phone-donut-scroll']")?.scrollTop ?? 0);
          assert.ok(scrollBefore > 50, `Expected scrolled Donut before opening part, got ${scrollBefore}`);
          await page.getByTestId("pv-donut-label-wireframe").click();
          await page.getByTestId("pv-donut-drawer").waitFor({ state: "visible" });

          const sheetMetrics = await page.evaluate(() => {
            const drawer = document.querySelector("[data-testid='pv-donut-drawer']")?.getBoundingClientRect();
            const tabs = document.querySelector("[data-testid='harness-bottom-tabs']")?.getBoundingClientRect();
            const closeBtn = document.querySelector("[data-testid='pv-detail-close']")?.getBoundingClientRect();
            return { drawerBottom: drawer?.bottom ?? 9999, tabsTop: tabs?.top ?? 0, closeW: closeBtn?.width ?? 0, closeH: closeBtn?.height ?? 0 };
          });
          assert.ok(sheetMetrics.drawerBottom <= sheetMetrics.tabsTop + 1, `Donut sheet covered bottom tabs (${sheetMetrics.drawerBottom} > ${sheetMetrics.tabsTop})`);
          assert.ok(sheetMetrics.closeW >= 44 && sheetMetrics.closeH >= 44, "Sheet close button must be >= 44x44px");
          assert.match(await page.getByTestId("pv-detail").innerText(), /Wireframe/);

          await page.getByTestId("pv-detail-close").click();
          await page.getByTestId("pv-donut-drawer").waitFor({ state: "hidden" });
          const scrollAfter = await page.evaluate(() => document.querySelector("[data-testid='pv-phone-donut-scroll']")?.scrollTop ?? -1);
          assert.equal(scrollAfter, scrollBefore, "Closing Donut part sheet must return to the same scroll position");

          // Switch to Map and measure fit & zoom controls
          await page.getByTestId("pv-switch-map").click();
          await page.getByTestId("pv-map-view").waitFor({ state: "visible" });
          await page.waitForTimeout(200);

          const mapFit = await page.evaluate(() => {
            const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
            const vpRect = document.querySelector("[data-testid='pv-map-viewport']")?.getBoundingClientRect();
            const canvasRect = document.querySelector(".pv-map-canvas")?.getBoundingClientRect();
            const ctrlBtns = [...document.querySelectorAll("[data-testid='pv-map-controls'] button")];
            const smallCtrls = ctrlBtns.filter((b) => {
              const r = b.getBoundingClientRect();
              return r.width < 43.5 || r.height < 43.5;
            }).length;
            const tabs = document.querySelector("[data-testid='harness-bottom-tabs']")?.getBoundingClientRect();
            const ctrlsBox = document.querySelector("[data-testid='pv-map-controls']")?.getBoundingClientRect();
            const linesVisible = getComputedStyle(document.querySelector(".pv-map-lines")).display !== "none";
            return {
              docOverflow,
              canvasFitsX: Boolean(vpRect && canvasRect && canvasRect.left >= vpRect.left - 2 && canvasRect.right <= vpRect.right + 2),
              canvasFitsY: Boolean(vpRect && canvasRect && canvasRect.top >= vpRect.top - 2 && canvasRect.bottom <= vpRect.bottom + 2),
              smallCtrls,
              ctrlsAboveTabs: Boolean(ctrlsBox && tabs && ctrlsBox.bottom <= tabs.top + 1),
              linesVisible,
            };
          });
          assert.ok(mapFit.docOverflow <= 1, `Map horizontal doc overflow ${mapFit.docOverflow}px at ${vp.width}x${vp.height}`);
          assert.equal(mapFit.canvasFitsX, true, `Map canvas clipped horizontally on fit view at ${vp.width}x${vp.height}`);
          assert.equal(mapFit.canvasFitsY, true, `Map canvas clipped vertically on fit view at ${vp.width}x${vp.height}`);
          assert.equal(mapFit.smallCtrls, 0, "Map zoom control buttons must be >= 44x44px");
          assert.equal(mapFit.ctrlsAboveTabs, true, "Map zoom controls must stay above bottom tab bar");
          assert.equal(mapFit.linesVisible, true, "Map connector lines must be visible on phone Map");

          if (vp.width === 390 && vp.height === 844 && SHOTS_OUT) {
            await page.screenshot({ path: path.join(SHOTS_OUT, "phone-map-390x844.png") });
          } else if (SHOTS_OUT) {
            await page.screenshot({ path: path.join(SHOTS_OUT, "phone-map-360x640.png") });
          }

          await context.close();
        }

        // ── 2. Real CDP touch gestures: 1-finger drag, 2-finger pinch around focal point, mid-drag 2nd finger, lift 1 finger, pointercancel, tap vs drag, open & return, rotation, two promises ──
        {
          const { page, context } = await openPage({
            contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
            initScript: `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "map");`,
            routeHandlers: makeBaseRoutes((r) => r.fulfill({ json: payload })),
            url: `${baseUrl}/?project=vibesquad`,
          });
          const cdp = await context.newCDPSession(page);

          await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
          await page.waitForTimeout(250);

          const vpBox = await page.getByTestId("pv-map-viewport").boundingBox();
          assert.ok(vpBox, "Viewport bounding box required");

          // Initial fit transform
          const txFit = await readTransform(page);
          assert.ok(txFit.scale > 0.2 && txFit.scale < 0.7, `Expected fit scale < 0.7, got ${txFit.scale}`);

          // Zoom in via button so panning has clear headroom
          await page.getByTestId("pv-map-zoom-in").click();
          await page.getByTestId("pv-map-zoom-in").click();
          await page.getByTestId("pv-map-zoom-in").click();
          await page.waitForTimeout(260);
          const txZoomed = await readTransform(page);
          assert.ok(txZoomed.scale > txFit.scale * 2, `Expected zoomed scale > 2x fit (${txZoomed.scale} vs ${txFit.scale})`);

          // 2a. Real one-finger drag (CDP touch) — must move map AND must NOT open any part AND must NOT trigger React re-render per move
          const renderCountBefore = await page.evaluate(() => {
            window.__pvMutations = 0;
            const root = document.querySelector("[data-testid='pv-map-viewport']");
            const obs = new MutationObserver(() => { window.__pvMutations += 1; });
            if (root) obs.observe(root, { childList: true, subtree: true });
            window.__pvObs = obs;
            return 0;
          });
          const dragStartX = vpBox.x + vpBox.width * 0.65;
          const dragStartY = vpBox.y + vpBox.height * 0.5;
          await sendTouch(cdp, "touchStart", [{ id: 1, x: dragStartX, y: dragStartY }]);
          for (let step = 1; step <= 6; step += 1) {
            await sendTouch(cdp, "touchMove", [{ id: 1, x: dragStartX - step * 15, y: dragStartY - step * 10 }]);
          }
          await sendTouch(cdp, "touchEnd", []);
          await page.waitForTimeout(100);
          const txAfterDrag = await readTransform(page);
          const mutationsDuringDrag = await page.evaluate(() => {
            window.__pvObs?.disconnect();
            return window.__pvMutations ?? renderCountBefore;
          });
          assert.ok(txAfterDrag.x < txZoomed.x - 40, `1-finger drag should pan X left (${txZoomed.x} -> ${txAfterDrag.x})`);
          assert.equal(mutationsDuringDrag, 0, `1-finger drag must not mutate/re-render Map DOM (${mutationsDuringDrag} mutations)`);
          assert.equal(await page.getByTestId("pv-map-drawer").count(), 0, "Drag must never open a part drawer");

          // 2b. Real two-finger pinch centered on an OFF-CENTER focal point
          const focalScreenX = vpBox.x + vpBox.width * 0.68;
          const focalScreenY = vpBox.y + vpBox.height * 0.42;
          const focalLocalX = focalScreenX - vpBox.x;
          const focalLocalY = focalScreenY - vpBox.y;
          const txBeforePinch = await readTransform(page);
          const contentXBefore = (focalLocalX - txBeforePinch.x) / txBeforePinch.scale;
          const contentYBefore = (focalLocalY - txBeforePinch.y) / txBeforePinch.scale;

          await sendTouch(cdp, "touchStart", [
            { id: 10, x: focalScreenX - 30, y: focalScreenY },
            { id: 11, x: focalScreenX + 30, y: focalScreenY },
          ]);
          for (let step = 1; step <= 5; step += 1) {
            const half = 30 + step * 12; // spreads 60px -> 180px (3x)
            await sendTouch(cdp, "touchMove", [
              { id: 10, x: focalScreenX - half, y: focalScreenY },
              { id: 11, x: focalScreenX + half, y: focalScreenY },
            ]);
          }
          await sendTouch(cdp, "touchEnd", []);
          await page.waitForTimeout(80);

          const txAfterPinch = await readTransform(page);
          assert.ok(txAfterPinch.scale > txBeforePinch.scale * 1.15, `Pinch should zoom in (${txBeforePinch.scale} -> ${txAfterPinch.scale})`);
          const screenXAfter = contentXBefore * txAfterPinch.scale + txAfterPinch.x;
          const screenYAfter = contentYBefore * txAfterPinch.scale + txAfterPinch.y;
          assert.ok(
            Math.abs(screenXAfter - focalLocalX) <= 10 && Math.abs(screenYAfter - focalLocalY) <= 10,
            `Pinch focal point drifted too far: expected (${focalLocalX.toFixed(1)}, ${focalLocalY.toFixed(1)}), got (${screenXAfter.toFixed(1)}, ${screenYAfter.toFixed(1)})`,
          );

          // 2c. Second finger arriving mid-drag + one finger lifting during pinch (no tap, no crash, smooth pan)
          const txBeforeCombo = await readTransform(page);
          await sendTouch(cdp, "touchStart", [{ id: 20, x: vpBox.x + 150, y: vpBox.y + 200 }]);
          await sendTouch(cdp, "touchMove", [{ id: 20, x: vpBox.x + 130, y: vpBox.y + 200 }]);
          // Second finger lands mid-drag
          await sendTouch(cdp, "touchStart", [
            { id: 20, x: vpBox.x + 130, y: vpBox.y + 200 },
            { id: 21, x: vpBox.x + 250, y: vpBox.y + 200 },
          ]);
          // Pinch in slightly
          await sendTouch(cdp, "touchMove", [
            { id: 20, x: vpBox.x + 155, y: vpBox.y + 200 },
            { id: 21, x: vpBox.x + 225, y: vpBox.y + 200 },
          ]);
          // First finger lifts while second stays down
          await sendTouch(cdp, "touchEnd", [{ id: 21, x: vpBox.x + 225, y: vpBox.y + 200 }]);
          // Remaining finger pans
          await sendTouch(cdp, "touchMove", [{ id: 21, x: vpBox.x + 255, y: vpBox.y + 220 }]);
          await sendTouch(cdp, "touchEnd", []);
          await page.waitForTimeout(80);
          const txAfterCombo = await readTransform(page);
          assert.ok(Number.isFinite(txAfterCombo.x) && Number.isFinite(txAfterCombo.scale), "Combo gesture produced NaN transform");
          assert.notEqual(txAfterCombo.scale, txBeforeCombo.scale, "Second finger mid-drag should transition into pinch zoom");
          assert.equal(await page.getByTestId("pv-map-drawer").count(), 0, "Lifting a finger from a pinch must never open a part");

          // 2d. Touch cancel mid-drag must never open a part or break next tap
          await sendTouch(cdp, "touchStart", [{ id: 30, x: vpBox.x + 190, y: vpBox.y + 240 }]);
          await sendTouch(cdp, "touchMove", [{ id: 30, x: vpBox.x + 170, y: vpBox.y + 240 }]);
          await sendTouch(cdp, "touchCancel", []);
          await page.waitForTimeout(100);
          assert.equal(await page.getByTestId("pv-map-drawer").count(), 0, "touchCancel must never open a part");

          // 2e. Real tap across a part opens it, shows pieces + done + worker, and closing returns to EXACT same transform
          await page.getByTestId("pv-map-fit").click();
          await page.waitForTimeout(240);
          const txReset = await readTransform(page);
          assert.ok(Math.abs(txReset.scale - txFit.scale) <= 0.02, `Fit button must return to full view (${txReset.scale} vs ${txFit.scale})`);

          // Zoom slightly so the Timeline part card is large and centered to tap cleanly
          await page.getByTestId("pv-map-zoom-in").click();
          await page.waitForTimeout(220);
          const partBox = await page.getByTestId("pv-map-part-timeline").boundingBox();
          assert.ok(partBox, "Timeline part button must be rendered");
          const tapX = partBox.x + partBox.width * 0.4;
          const tapY = partBox.y + partBox.height * 0.5;
          const txBeforeOpen = await readTransform(page);

          // Real drag starting ON the part button MUST NOT open it
          await sendTouch(cdp, "touchStart", [{ id: 40, x: tapX, y: tapY }]);
          await sendTouch(cdp, "touchMove", [{ id: 40, x: tapX - 35, y: tapY }]);
          await sendTouch(cdp, "touchEnd", []);
          await page.waitForTimeout(180);
          assert.equal(await page.getByTestId("pv-map-drawer").count(), 0, "Dragging across a part button must NOT open it");

          // Re-measure after drag and perform clean real tap (< 2px movement)
          const partBox2 = await page.getByTestId("pv-map-part-timeline").boundingBox();
          const txBeforeTap = await readTransform(page);
          await sendTouch(cdp, "touchStart", [{ id: 41, x: partBox2.x + partBox2.width * 0.4, y: partBox2.y + partBox2.height * 0.5 }]);
          await sendTouch(cdp, "touchEnd", []);
          await page.getByTestId("pv-map-drawer").waitFor({ state: "visible", timeout: 5_000 });
          const drawerText = await page.getByTestId("pv-detail").innerText();
          assert.match(drawerText, /Timeline/);
          assert.match(drawerText, /Hub UI builder/);
          assert.match(drawerText, /Rows open to their pieces/);

          if (SHOTS_OUT) await page.screenshot({ path: path.join(SHOTS_OUT, "phone-open-part-390x844.png") });

          // Close via close button and verify exact transform preserved
          await page.getByTestId("pv-detail-close").click();
          await page.getByTestId("pv-map-drawer").waitFor({ state: "hidden" });
          const txAfterClose = await readTransform(page);
          assert.equal(txAfterClose.x, txBeforeTap.x, "Closing part drawer must return to same X on Map");
          assert.equal(txAfterClose.y, txBeforeTap.y, "Closing part drawer must return to same Y on Map");
          assert.equal(txAfterClose.scale, txBeforeTap.scale, "Closing part drawer must return to same scale on Map");
          assert.ok(Number.isFinite(txBeforeOpen.scale));

          // 2f. Rotation (portrait -> landscape -> portrait)
          await page.getByTestId("pv-map-fit").click();
          await page.waitForTimeout(220);
          await page.setViewportSize({ width: 844, height: 390 });
          await page.waitForTimeout(220);
          const rotFit = await page.evaluate(() => {
            const vp = document.querySelector("[data-testid='pv-map-viewport']")?.getBoundingClientRect();
            const canvas = document.querySelector(".pv-map-canvas")?.getBoundingClientRect();
            return Boolean(vp && canvas && canvas.right > vp.left + 20 && canvas.left < vp.right - 20 && canvas.bottom > vp.top + 20 && canvas.top < vp.bottom - 20);
          });
          assert.equal(rotFit, true, "Map must stay visible and refitted after rotation to landscape");
          await page.setViewportSize({ width: 390, height: 844 });
          await page.waitForTimeout(220);

          // 2g. Two promises picker
          const picker = page.getByTestId("pv-phone-promise-select");
          await picker.waitFor({ state: "visible" });
          await picker.selectOption("android-app");
          await page.waitForTimeout(200);
          assert.match(await page.getByTestId("pv-map-view").innerText(), /The Android app works/);
          assert.match(await page.getByTestId("pv-promise-count").innerText(), /0 of 10/);

          // Keyboard route (+, -, 0)
          await page.getByTestId("pv-map-viewport").focus();
          const txKey0 = await readTransform(page);
          await page.keyboard.press("+");
          await page.waitForTimeout(220);
          const txKeyPlus = await readTransform(page);
          assert.ok(txKeyPlus.scale > txKey0.scale, "Keyboard + must zoom in");
          await page.keyboard.press("0");
          await page.waitForTimeout(220);
          const txKeyReset = await readTransform(page);
          assert.ok(Math.abs(txKeyReset.scale - txKey0.scale) <= 0.02, "Keyboard 0 must reset to full view");

          await context.close();
        }

        // ── 3. Empty, Loading, and Failed-to-load states at phone size ──
        {
          // Empty
          const { page: emptyPage, context: emptyCtx } = await openPage({
            contextOptions: { viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
            routeHandlers: makeBaseRoutes((r) => r.fulfill({ json: { promises: [] } })),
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
            routeHandlers: makeBaseRoutes(async (r) => { await loadGate; await r.fulfill({ json: payload }); }),
            url: `${baseUrl}/?project=vibesquad`,
          });
          await loadPage.getByTestId("pv-loading").waitFor({ state: "visible", timeout: 15_000 });
          assert.match(await loadPage.getByTestId("pv-loading").innerText(), /Loading timeline/i);
          releaseLoad();
          await loadPage.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 15_000 });
          await loadCtx.close();

          // Failed to load + Retry recovery
          let errCalls = 0;
          const { page: errPage, context: errCtx } = await openPage({
            contextOptions: { viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
            routeHandlers: makeBaseRoutes((r) => {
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
          await errPage.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 15_000 });
          await errCtx.close();
        }

        // ── 4. Reduced motion respected ──
        {
          const { page, context } = await openPage({
            contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: "reduce", colorScheme: "dark" },
            initScript: `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "map");`,
            routeHandlers: makeBaseRoutes((r) => r.fulfill({ json: payload })),
            url: `${baseUrl}/?project=vibesquad`,
          });
          await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 15_000 });
          await page.getByTestId("pv-map-zoom-in").click();
          const transitionDur = await page.evaluate(() => getComputedStyle(document.querySelector("[data-testid='pv-map-panzoom-layer']")).transitionDuration);
          assert.ok(transitionDur === "0s" || transitionDur === "0ms", `Expected 0s transition under reduced motion, got ${transitionDur}`);
          await context.close();
        }
      } finally {
        if (harness) await harness.close();
      }
    },
  );
});
