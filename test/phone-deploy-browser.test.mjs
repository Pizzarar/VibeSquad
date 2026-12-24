// Browser tests for Phone play station "Try a branch" deploy UI (@and P5b, idea-2868).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getLocalToken, LOCAL_COOKIE, resetLocalTokenForTest } from "../server/auth.mjs";
import { createFakeDeviceHost } from "../server/device-fake.mjs";
import { createDeviceRoutes } from "../server/device-routes.mjs";
import { browserSkipReason, findBrowser, REPO_ROOT, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".json": "application/json; charset=utf-8",
};

function startDeployPhoneServer({ devices, fakeStepDelayMs = 60, builder = null } = {}) {
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevFake = process.env.VS_DEVICE_FAKE;
  const tmpBase = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || path.join(os.homedir(), ".cache", "vs-test-tmp", "unit-and-phone-p5b");
  fs.mkdirSync(tmpBase, { recursive: true });
  const tmpHome = fs.mkdtempSync(path.join(tmpBase, "vs-phone-p5b-home-"));
  const tmpScratch = path.join(tmpHome, "scratch");
  fs.mkdirSync(tmpScratch, { recursive: true });
  process.env.VIBESQUAD_HOME = tmpHome;
  process.env.VS_DEVICE_FAKE = "1";
  resetLocalTokenForTest();
  const localToken = getLocalToken();
  const cookieValue = createHash("sha256").update(`vs_local-cookie:${localToken}`).digest("hex");

  const host = createFakeDeviceHost({
    width: 144,
    height: 256,
    fps: 10,
    name: "VS Fake Phone",
    leaseRetryMs: [5, 10],
    ...(devices ? { devices } : {}),
  });
  const deviceRoutes = createDeviceRoutes({
    getHost: () => host,
    deployOpts: {
      home: tmpHome,
      scratchRoot: tmpScratch,
      fakeStepDelayMs,
      ...(builder ? { builder } : {}),
    },
  });
  const distDir = path.join(REPO_ROOT, "dist");

  const server = createServer((req, res) => {
    const handled = deviceRoutes.handleHttp(req, res);
    if (handled !== false) return;
    const urlPath = (req.url || "/").split("?")[0];
    const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
    const abs = path.resolve(distDir, rel);
    if (!abs.startsWith(distDir) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    res.setHeader("content-type", MIME[ext] || "application/octet-stream");
    res.end(fs.readFileSync(abs));
  });
  server.on("upgrade", deviceRoutes.upgradeListener);

  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve({
        baseUrl,
        cookieValue,
        fakeHost: host,
        deviceRoutes,
        async close() {
          await deviceRoutes.closeAll();
          await new Promise((r) => server.close(r));
          fs.rmSync(tmpHome, { recursive: true, force: true });
          resetLocalTokenForTest();
          if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
          else process.env.VIBESQUAD_HOME = prevHome;
          if (prevFake === undefined) delete process.env.VS_DEVICE_FAKE;
          else process.env.VS_DEVICE_FAKE = prevFake;
        },
      });
    });
    server.once("error", reject);
  });
}

const SHELL_ROUTES = [
  ["**/__vibesquad/device/**", (r) => r.continue()],
  [
    /\/__vibesquad\/try-builds(?:\?|$)/,
    (r) =>
      r.fulfill({
        json: {
          ok: true,
          options: [
            { ref: "master", title: "Latest finished work", updatedAt: "2026-12-24T20:00:00Z", landed: true, state: "ready" },
            { ref: "unit-and-phone-p5b", title: "Try a branch on the phone", updatedAt: "2026-12-24T20:30:00Z", state: "ready" },
          ],
        },
      }),
  ],
  ["**/api/teams", (r) => r.fulfill({ json: TEAMS_REGISTRY })],
  ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
  ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
  ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
  ["**/__vibesquad/scheduler/status", (r) => r.fulfill({ json: { projects: { vibesquad: { waveNumber: 1 } }, work: [], laneNext: {}, promises: [] } })],
  [/\/__vibesquad\/leave(?:\?|$)/, (r) => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
  [/\/__vibesquad\/return(?:\?|$)/, (r) => r.fulfill({ json: { projects: [] } })],
  [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
  ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
  [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
  [/\/__vibesquad\/proposals(?:\/|\?|$)/, (r) => r.fulfill({ json: { ok: true, items: [], proposals: [], stages: {} } })],
];

const AGENTS = [
  { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
];

const SHELL_INIT = `
  localStorage.setItem("vs.skin", "off");
  localStorage.setItem("vs.vibePicked", "1");
  localStorage.setItem("vs.shell", "v2");
  localStorage.setItem("vs.firstRunDone", "1");
  localStorage.setItem("vs.theme", "dark");
  window.EventSource = class {
    constructor() {
      setTimeout(() => {
        this.onopen && this.onopen();
        this.onmessage && this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
        this.onmessage && this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(AGENTS)} }) });
      }, 30);
    }
    close() {}
    addEventListener() {}
  };
`;

async function openPhoneStation(page) {
  await page.getByTestId("shell-v2-build-timeline").waitFor();
  const phoneTab = page.locator("#station-tab-phone");
  if (!(await phoneTab.isVisible())) {
    const more = page.locator("summary.shell-v2-station-more-summary");
    if (await more.isVisible()) await more.click();
  }
  await phoneTab.waitFor({ state: "visible" });
  await phoneTab.click();
  const pane = page.getByTestId("phone-pane");
  await pane.waitFor();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live",
    null,
    { timeout: 10_000 },
  );
  return pane;
}

async function measureFrame(pane) {
  const frame = await pane.getByTestId("phone-screen-frame").boundingBox();
  assert.ok(frame);
  return {
    x: Number(frame.x.toFixed(1)),
    y: Number(frame.y.toFixed(1)),
    width: Number(frame.width.toFixed(1)),
    height: Number(frame.height.toFixed(1)),
  };
}

async function assertFrameUnchanged(pane, ref, label) {
  const cur = await measureFrame(pane);
  assert.ok(
    Math.abs(cur.x - ref.x) <= 0.5 &&
      Math.abs(cur.y - ref.y) <= 0.5 &&
      Math.abs(cur.width - ref.width) <= 0.5 &&
      Math.abs(cur.height - ref.height) <= 0.5,
    `${label}: phone frame moved/resized ${JSON.stringify(cur)} != ${JSON.stringify(ref)}`,
  );
}

async function assertNoHorizontalOverflow(page, label) {
  const res = await page.evaluate(() => {
    const pane = document.querySelector('[data-testid="phone-pane"]');
    const panel = document.querySelector('[data-testid="phone-panel"]');
    return {
      paneOverflow: pane ? pane.scrollWidth > pane.clientWidth + 1 : true,
      panelOverflow: panel ? panel.scrollWidth > panel.clientWidth + 1 : false,
    };
  });
  assert.equal(res.paneOverflow, false, `${label}: phone-pane must not overflow horizontally`);
  assert.equal(res.panelOverflow, false, `${label}: phone-panel must not overflow horizontally`);
}

async function assertCueClearOfPhoneAndControls(page, label) {
  const res = await page.evaluate(() => {
    const cue = document.querySelector('[data-testid="phone-panel-scroll-cue"]');
    if (!cue) return { visible: false };
    const cr = cue.getBoundingClientRect();
    const overlaps = (a, b) =>
      a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0 &&
      a.left < b.right - 0.5 && a.right > b.left + 0.5 &&
      a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;

    const panel = document.querySelector('[data-testid="phone-panel"]');
    const body = document.querySelector(".pp-body");
    const panelStyle = panel ? getComputedStyle(panel) : null;
    const scroller =
      panel && panelStyle && (panelStyle.overflowY === "auto" || panelStyle.overflowY === "scroll") && panel.clientHeight > 0
        ? panel
        : body;
    const scrollerRect = scroller ? scroller.getBoundingClientRect() : null;
    const cueOverlapsScroller = scrollerRect ? overlaps(cr, scrollerRect) : false;

    const clipToScroller = (r, el) => {
      if (!scroller || !scrollerRect || !scroller.contains(el)) return r;
      const left = Math.max(r.left, scrollerRect.left);
      const right = Math.min(r.right, scrollerRect.right);
      const top = Math.max(r.top, scrollerRect.top);
      const bottom = Math.min(r.bottom, scrollerRect.bottom);
      return { left, right, top, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
    };

    const frame = document.querySelector('[data-testid="phone-screen-frame"]');
    const frameOverlap = frame ? overlaps(cr, clipToScroller(frame.getBoundingClientRect(), frame)) : false;

    const overlappingControls = [];
    const controls = document.querySelectorAll(
      '[data-testid="phone-panel"] button, [data-testid="phone-panel"] input, [data-testid="phone-panel"] .pp-deploy-step, [data-testid="phone-panel"] .pp-card-head',
    );
    for (const el of controls) {
      if (overlaps(cr, clipToScroller(el.getBoundingClientRect(), el))) {
        overlappingControls.push(el.textContent?.trim() || el.tagName);
      }
    }
    return { visible: true, frameOverlap, cueOverlapsScroller, overlappingControls };
  });
  if (!res.visible) return;
  assert.equal(res.frameOverlap, false, `${label}: scroll cue must not overlap phone frame`);
  assert.equal(res.cueOverlapsScroller, false, `${label}: scroll cue must sit outside the active scroller`);
  assert.deepEqual(res.overlappingControls, [], `${label}: scroll cue must not overlap any control`);
}

async function assertCueHiddenAtScrollEnd(page, label) {
  const result = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="phone-panel"]');
    const body = document.querySelector(".pp-body");
    const panelStyle = panel ? getComputedStyle(panel) : null;
    const scroller =
      panel && panelStyle && (panelStyle.overflowY === "auto" || panelStyle.overflowY === "scroll") && panel.clientHeight > 0
        ? panel
        : body;
    if (!scroller) return { ok: false, reason: "no scroller" };
    const prevTop = scroller.scrollTop;
    scroller.scrollTop = scroller.scrollHeight;
    return { ok: true, prevTop, isBody: scroller === body };
  });
  assert.equal(result.ok, true, `${label}: expected active scroller`);
  await page.waitForTimeout(80);
  const cueCount = await page.getByTestId("phone-panel-scroll-cue").count();
  assert.equal(cueCount, 0, `${label}: scroll cue must be hidden at the end of scroll`);
  await page.evaluate((prevTop) => {
    const panel = document.querySelector('[data-testid="phone-panel"]');
    const body = document.querySelector(".pp-body");
    const panelStyle = panel ? getComputedStyle(panel) : null;
    const scroller =
      panel && panelStyle && (panelStyle.overflowY === "auto" || panelStyle.overflowY === "scroll") && panel.clientHeight > 0
        ? panel
        : body;
    if (scroller) scroller.scrollTop = prevTop;
  }, result.prevTop);
  await page.waitForTimeout(80);
}

async function captureShots(page, _pane, shotDir, stateName) {
  if (!shotDir) return;
  fs.mkdirSync(shotDir, { recursive: true });
  for (const theme of ["dark", "light"]) {
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    for (const vp of [
      { width: 1440, height: 900, tag: "1440" },
      { width: 1085, height: 800, tag: "1085" },
      { width: 601, height: 844, tag: "601" },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(120);
      await assertNoHorizontalOverflow(page, `${stateName} (${theme}) ${vp.tag}`);
      // Take screenshot WITHOUT scrolling first.
      await page.screenshot({ path: path.join(shotDir, `deploy-${stateName}-${theme}-${vp.tag}.png`), animations: "disabled" });
    }
  }
  await page.evaluate(() => {
    document.documentElement.setAttribute("data-theme", "dark");
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(60);
}

test("Try a branch: suggestions, 1085 no-scroll visibility, busy-other-branch, success, failure, missing-tools + copy, real 390 viewport, and unchanged phone frame", { skip, timeout: 150_000 }, async (t) => {
  const srv = await startDeployPhoneServer({ fakeStepDelayMs: 60 });
  const shotDir = process.env.PHONE_DEPLOY_SHOTS_DIR || null;

  try {
    await withBrowserSession(
      {
        signal: t.signal,
        workTimeoutMs: 140_000,
        chromium: pw.chromium,
        exe,
        serve: async () => ({ baseUrl: srv.baseUrl, close: async () => {} }),
      },
      async ({ baseUrl, openPage }) => {
        const { page, context } = await openPage({
          url: `${baseUrl}/?team=vibesquad&focus=1`,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: SHELL_INIT,
          routeHandlers: SHELL_ROUTES,
          defaultTimeout: 10_000,
        });
        await context.addCookies([
          { name: LOCAL_COOKIE, value: srv.cookieValue, url: baseUrl, httpOnly: true, sameSite: "Strict" },
        ]);

        const pane = await openPhoneStation(page);
        const deployCard = pane.getByTestId("phone-deploy-card");
        await deployCard.waitFor();
        assert.equal(await deployCard.getAttribute("data-deploy-state"), "idle");

        // Plain description line explains what will happen
        const descText = await pane.getByTestId("phone-deploy-desc").innerText();
        assert.ok(descText.includes("replaces the VibeSquad app") && descText.includes("several minutes"), `Unexpected description: ${descText}`);

        // Branch suggestions really show up (proves project prop is passed to PhoneDeployCard)
        await pane.getByTestId("phone-deploy-suggestions").waitFor();
        const suggestionButtons = await pane.getByTestId("phone-deploy-suggestion-btn").allInnerTexts();
        assert.deepEqual(suggestionButtons, ["master", "unit-and-phone-p5b"]);
        const datalistValues = await pane.getByTestId("phone-deploy-branch-list").locator("option").evaluateAll((opts) => opts.map((o) => o.value));
        assert.deepEqual(datalistValues, ["master", "unit-and-phone-p5b"]);

        // Record baseline phone frame at 1440, 1085, and 601 (narrowest reachable desktop viewport)
        const frame1440 = await measureFrame(pane);
        await page.setViewportSize({ width: 1085, height: 800 });
        await page.waitForTimeout(100);
        const frame1085 = await measureFrame(pane);
        // At 1085, scroll cue shows when panel has more content below, overlaps nothing, and hides at scroll end
        const cueVisible1085 = await pane.getByTestId("phone-panel-scroll-cue").isVisible();
        assert.equal(cueVisible1085, true, "Scroll cue should be visible at 1085 when panel has more content below");
        await assertCueClearOfPhoneAndControls(page, "idle 1085");
        await assertCueHiddenAtScrollEnd(page, "idle 1085");

        // Verify narrowest reachable real desktop viewport (601px -> @container pp <= 680px)
        await page.setViewportSize({ width: 601, height: 844 });
        await page.waitForTimeout(100);
        assert.equal(await pane.isVisible(), true, "Phone pane must be visible at 601px real viewport");
        await assertNoHorizontalOverflow(page, "idle 601");
        const frame601 = await measureFrame(pane);
        assert.equal(await pane.getByTestId("phone-panel-scroll-cue").isVisible(), true, "Scroll cue should be visible at 601 when body has more content below");
        await assertCueClearOfPhoneAndControls(page, "idle 601");
        await assertCueHiddenAtScrollEnd(page, "idle 601");

        // Verify every idle control in the card is >= 44px tall at 601px (<= 680px)
        const idleHeights601 = await page.evaluate(() => {
          const card = document.querySelector('[data-testid="phone-deploy-card"]');
          if (!card) return [];
          return Array.from(card.querySelectorAll("input, button")).map((el) => ({
            testId: el.getAttribute("data-testid") || el.tagName,
            height: Math.round(el.getBoundingClientRect().height * 10) / 10,
          }));
        });
        assert.ok(idleHeights601.length >= 4, `Expected input, start, and recent buttons at 601px: ${JSON.stringify(idleHeights601)}`);
        for (const item of idleHeights601) {
          assert.ok(item.height >= 44, `Control ${item.testId} must be >= 44px tall at 601px, got ${item.height}`);
        }

        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(80);

        await captureShots(page, pane, shotDir, "idle");

        // 1. Focus separation: clicking a suggestion and typing in branch field does NOT send keys to the phone
        const branchInput = pane.getByTestId("phone-deploy-branch-input");
        const logBeforeBranchType = srv.fakeHost.controlLog.length;
        await pane.getByTestId("phone-deploy-suggestion-btn").first().click();
        assert.equal(await branchInput.inputValue(), "master");
        await branchInput.click();
        await page.keyboard.press("End");
        await page.waitForTimeout(60);
        assert.equal(
          srv.fakeHost.controlLog.length,
          logBeforeBranchType,
          "Typing in branch field must not send key events to the phone",
        );

        // Reverse focus separation: focusing phone screen and typing sends keys to phone and NOT to branch field
        await pane.getByTestId("phone-screen-frame").focus();
        await pane.getByTestId("phone-focus-bar").waitFor();
        await page.keyboard.press("z");
        await page.waitForTimeout(80);
        assert.equal(await branchInput.inputValue(), "master", "Typing on phone screen must not alter branch input");
        assert.ok(
          srv.fakeHost.controlLog.slice(logBeforeBranchType).some((m) => m.type === "text" && m.text === "z"),
          "Typing on phone screen must still reach phone",
        );
        await page.keyboard.press("Escape");
        await pane.getByTestId("phone-focus-bar").waitFor({ state: "detached" });

        // 2. Active building state at 1085 WITHOUT scrolling first: progress and Cancel must be inside panel's visible area
        const ownBuildingJob = {
          jobId: "dep_ownbuild01",
          deviceId: "dev_fakeemulator01",
          project: "vibesquad",
          ref: "master",
          slug: "master",
          sha: "1234567890abcdef1234567890abcdef12345678",
          target: "x86_64",
          phase: "building",
          reusedApk: false,
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          finishedAt: null,
          code: null,
          error: null,
        };
        const ownBuildPost = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ job: ownBuildingJob }) });
          }
          return route.continue();
        };
        const ownBuildPoll = (route) =>
          route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ job: ownBuildingJob }) });

        await page.route("**/__vibesquad/device/*/deploy", ownBuildPost);
        await page.route("**/__vibesquad/device/*/deploy/dep_ownbuild01", ownBuildPoll);

        await page.setViewportSize({ width: 1085, height: 800 });
        await page.waitForTimeout(80);
        const pageScrollBefore1085 = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
        await pane.getByTestId("phone-deploy-start-btn").click();
        await pane.getByTestId("phone-deploy-progress").waitFor();
        await page.waitForTimeout(160);

        // Verify WITHOUT scrolling first that progress and Cancel are inside the panel's visible area and cue overlaps nothing
        const vis1085 = await page.evaluate(() => {
          const panel = document.querySelector('[data-testid="phone-panel"]');
          const prog = document.querySelector('[data-testid="phone-deploy-progress"]');
          const cancel = document.querySelector('[data-testid="phone-deploy-cancel-btn"]');
          if (!panel || !prog || !cancel) return null;
          const pr = panel.getBoundingClientRect();
          const pgr = prog.getBoundingClientRect();
          const cr = cancel.getBoundingClientRect();
          return {
            panelTop: pr.top,
            panelBottom: pr.bottom,
            progTop: pgr.top,
            progBottom: pgr.bottom,
            cancelTop: cr.top,
            cancelBottom: cr.bottom,
            winX: window.scrollX,
            winY: window.scrollY,
          };
        });
        assert.ok(vis1085, "Panel, progress, and cancel must exist");
        assert.equal(vis1085.winX, pageScrollBefore1085.x, "Page must not scroll horizontally");
        assert.equal(vis1085.winY, pageScrollBefore1085.y, "Page must not scroll vertically");
        assert.ok(
          vis1085.progTop >= vis1085.panelTop - 1 && vis1085.progBottom <= vis1085.panelBottom + 1,
          `At 1085 without scrolling, progress must be inside panel visible area: ${JSON.stringify(vis1085)}`,
        );
        assert.ok(
          vis1085.cancelTop >= vis1085.panelTop - 1 && vis1085.cancelBottom <= vis1085.panelBottom + 1,
          `At 1085 without scrolling, Cancel must be inside panel visible area: ${JSON.stringify(vis1085)}`,
        );
        await assertCueClearOfPhoneAndControls(page, "building 1085");
        await assertCueHiddenAtScrollEnd(page, "building 1085");

        // Top-of-pane status button is visible without scrolling
        const topStatus1085 = pane.getByTestId("phone-deploy-top-status");
        assert.equal(await topStatus1085.isVisible(), true, "Top deploy status line must be visible at 1085");
        assert.ok((await topStatus1085.innerText()).includes("Building master…"));

        // Verify accessible step markers (aria-current="step", text/icon marks for done and active)
        const stepCheck = await pane.locator(".pp-deploy-steps li").evaluateAll((lis) =>
          lis.map((li) => ({
            text: li.textContent?.trim(),
            ariaCurrent: li.getAttribute("aria-current"),
            cls: li.className,
          })),
        );
        assert.ok(stepCheck[0].text.includes("✓") && stepCheck[0].cls.includes("is-done"), `Step 0 done mark: ${JSON.stringify(stepCheck[0])}`);
        assert.equal(stepCheck[1].ariaCurrent, "step");
        assert.ok(stepCheck[1].text.includes("●") && stepCheck[1].cls.includes("is-active"), `Step 1 active mark: ${JSON.stringify(stepCheck[1])}`);

        // Verify light-mode Done/Prepare contrast is >= 4.5:1
        await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
        await page.waitForTimeout(60);
        const doneStepContrast = await page.evaluate(() => {
          const el = document.querySelector(".pp-deploy-step.is-done");
          if (!el) return 0;
          const st = getComputedStyle(el);
          const parseRgb = (s) => {
            const m = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
            return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
          };
          const lum = ([r, g, b]) => {
            const [rs, gs, bs] = [r, g, b].map((v) => {
              const c = v / 255;
              return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
          };
          const l1 = lum(parseRgb(st.color));
          const l2 = lum(parseRgb(st.backgroundColor));
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        });
        assert.ok(doneStepContrast >= 4.5, `Light-mode Done/Prepare contrast must be >= 4.5:1, got ${doneStepContrast.toFixed(2)}:1`);
        await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
        await page.waitForTimeout(60);

        await assertFrameUnchanged(pane, frame1085, "building 1085");

        // Verify at 601px: top status line visible without scrolling, frame unchanged, cue overlaps neither phone nor controls, cue hidden at end, Cancel >= 44px
        await page.setViewportSize({ width: 601, height: 844 });
        await page.waitForTimeout(100);
        await assertFrameUnchanged(pane, frame601, "building 601");
        assert.equal(await pane.getByTestId("phone-deploy-top-status").isVisible(), true, "Top deploy status must be visible at 601 without scrolling");
        await assertCueClearOfPhoneAndControls(page, "building 601");
        await assertCueHiddenAtScrollEnd(page, "building 601");
        // Clicking the top status button scrolls .pp-body to bring progress into view
        await pane.getByTestId("phone-deploy-top-status").click();
        await page.waitForFunction(
          () => {
            const body = document.querySelector(".pp-body");
            const prog = document.querySelector('[data-testid="phone-deploy-progress"]');
            if (!body || !prog) return false;
            const br = body.getBoundingClientRect();
            const pr = prog.getBoundingClientRect();
            return pr.top >= br.top - 1 && pr.bottom <= br.bottom + 1;
          },
          null,
          { timeout: 2_000 },
        );
        const cancelBox601 = await pane.getByTestId("phone-deploy-cancel-btn").boundingBox();
        assert.ok(cancelBox601 && cancelBox601.height >= 44, `Cancel button must be >= 44px tall at 601px, got ${JSON.stringify(cancelBox601)}`);

        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(80);
        await assertFrameUnchanged(pane, frame1440, "building 1440");

        await captureShots(page, pane, shotDir, "building");
        await page.unroute("**/__vibesquad/device/*/deploy", ownBuildPost);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_ownbuild01", ownBuildPoll);

        // Reset to idle by cancelling via stubbed cancel
        const cancelOwn = (route) =>
          route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ job: { ...ownBuildingJob, phase: "cancelled", code: "CANCELLED", finishedAt: new Date().toISOString() } }),
          });
        await page.route("**/__vibesquad/device/*/deploy/cancel", cancelOwn);
        await pane.getByTestId("phone-deploy-cancel-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "cancelled",
          null,
          { timeout: 10_000 },
        );
        await page.unroute("**/__vibesquad/device/*/deploy/cancel", cancelOwn);

        // Also test starting Build & open directly at 601px: active build state (top line + auto-scrolled progress) is visible without scrolling first
        await page.route("**/__vibesquad/device/*/deploy", ownBuildPost);
        await page.route("**/__vibesquad/device/*/deploy/dep_ownbuild01", ownBuildPoll);
        await page.setViewportSize({ width: 601, height: 844 });
        await page.waitForTimeout(80);
        await pane.getByTestId("phone-deploy-start-btn").scrollIntoViewIfNeeded();
        await pane.getByTestId("phone-deploy-start-btn").click();
        await pane.getByTestId("phone-deploy-progress").waitFor();
        await page.waitForFunction(
          () => {
            const body = document.querySelector(".pp-body");
            const prog = document.querySelector('[data-testid="phone-deploy-progress"]');
            const cancel = document.querySelector('[data-testid="phone-deploy-cancel-btn"]');
            if (!body || !prog || !cancel) return false;
            const br = body.getBoundingClientRect();
            const pr = prog.getBoundingClientRect();
            const cr = cancel.getBoundingClientRect();
            return (
              pr.top >= br.top - 1 &&
              pr.bottom <= br.bottom + 1 &&
              cr.top >= br.top - 1 &&
              cr.bottom <= br.bottom + 1
            );
          },
          null,
          { timeout: 2_000 },
        );
        const vis601Start = await page.evaluate(() => {
          const body = document.querySelector(".pp-body");
          const prog = document.querySelector('[data-testid="phone-deploy-progress"]');
          const cancel = document.querySelector('[data-testid="phone-deploy-cancel-btn"]');
          const topBtn = document.querySelector('[data-testid="phone-deploy-top-status"]');
          if (!body || !prog || !cancel || !topBtn) return null;
          const br = body.getBoundingClientRect();
          const pr = prog.getBoundingClientRect();
          const cr = cancel.getBoundingClientRect();
          const tr = topBtn.getBoundingClientRect();
          return {
            bodyTop: br.top,
            bodyBottom: br.bottom,
            progTop: pr.top,
            progBottom: pr.bottom,
            cancelTop: cr.top,
            cancelBottom: cr.bottom,
            topBtnVisible: tr.width > 0 && tr.height > 0 && tr.top >= 0 && tr.bottom <= window.innerHeight,
          };
        });
        assert.ok(vis601Start, "Expected 601px build visibility measurements");
        assert.equal(vis601Start.topBtnVisible, true, "At 601, top status line must be visible in viewport");
        assert.ok(
          vis601Start.progTop >= vis601Start.bodyTop - 1 && vis601Start.progBottom <= vis601Start.bodyBottom + 1,
          `At 601 after Build & open, progress must auto-scroll into .pp-body: ${JSON.stringify(vis601Start)}`,
        );
        assert.ok(
          vis601Start.cancelTop >= vis601Start.bodyTop - 1 && vis601Start.cancelBottom <= vis601Start.bodyBottom + 1,
          `At 601 after Build & open, Cancel must be visible in .pp-body: ${JSON.stringify(vis601Start)}`,
        );
        await page.unroute("**/__vibesquad/device/*/deploy", ownBuildPost);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_ownbuild01", ownBuildPoll);
        await page.route("**/__vibesquad/device/*/deploy/cancel", cancelOwn);
        await pane.getByTestId("phone-deploy-cancel-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "cancelled",
          null,
          { timeout: 10_000 },
        );
        await page.unroute("**/__vibesquad/device/*/deploy/cancel", cancelOwn);
        await page.evaluate(() => {
          const body = document.querySelector(".pp-body");
          if (body) body.scrollTop = 0;
        });
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(80);

        // 3. Success (new build + reused) + verify unchanged frame
        await branchInput.fill("master");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
          null,
          { timeout: 10_000 },
        );
        assert.equal(await pane.getByTestId("phone-deploy-result-branch").innerText(), "master");
        assert.match(await pane.getByTestId("phone-deploy-result-commit").innerText(), /^[0-9a-f]{7}$/);
        assert.equal(await pane.getByTestId("phone-deploy-result-source").innerText(), "New build");
        assert.ok(srv.fakeHost.installLog.length >= 1, "Fake host received install");
        assert.ok(srv.fakeHost.shellLog.length >= 1, "Fake host received am start launch");
        await assertFrameUnchanged(pane, frame1440, "done 1440");
        await page.setViewportSize({ width: 601, height: 844 });
        await page.waitForTimeout(80);
        await assertFrameUnchanged(pane, frame601, "done 601");
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(80);

        await captureShots(page, pane, shotDir, "done");

        // Second run of same branch reuses cached APK
        await pane.getByTestId("phone-deploy-start-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-result-source"]')?.textContent === "Reused saved build",
          null,
          { timeout: 10_000 },
        );

        // 4. Failure with details toggle (fake/fail-building) + Details >= 44px at 390
        await branchInput.fill("fake/fail-building");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "failed",
          null,
          { timeout: 10_000 },
        );
        assert.equal(await pane.getByTestId("phone-deploy-error-title").innerText(), "The app could not be built");
        assert.equal(await pane.getByTestId("phone-deploy-details").count(), 0, "Details must start collapsed");
        await page.waitForTimeout(80);
        await page.setViewportSize({ width: 601, height: 844 });
        await page.waitForTimeout(80);
        await assertFrameUnchanged(pane, frame601, "failed 601");
        const detailsBox601 = await pane.getByTestId("phone-deploy-details-btn").boundingBox();
        assert.ok(detailsBox601 && detailsBox601.height >= 44, `Details button must be >= 44px tall at 601px, got ${JSON.stringify(detailsBox601)}`);
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(80);
        await pane.getByTestId("phone-deploy-details-btn").click();
        const detailsText = await pane.getByTestId("phone-deploy-details").innerText();
        assert.ok(detailsText.includes("fake_broken") || detailsText.includes("FAILED"), `Expected sanitized build error in details, got: ${detailsText}`);
        await assertFrameUnchanged(pane, frame1440, "failed 1440");

        await captureShots(page, pane, shotDir, "failed");

        // 5. Missing Android tools (stub 503 MISSING_TOOLCHAIN) + non-developer line + Copy list button
        const missingHandler = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({
                code: "MISSING_TOOLCHAIN",
                error: "Cannot build Android preview APK: missing Android SDK; Android NDK",
                missing: [
                  "Android SDK (set ANDROID_HOME/ANDROID_SDK_ROOT)",
                  "Android NDK (set NDK_HOME/ANDROID_NDK_HOME or install under <sdk>/ndk)",
                  "JDK (set JAVA_HOME or install JDK 17+)",
                ],
              }),
            });
          }
          return route.continue();
        };
        await page.route("**/__vibesquad/device/*/deploy", missingHandler);
        await branchInput.fill("master");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await pane.getByTestId("phone-deploy-missing-list").waitFor();
        assert.equal(await pane.getByTestId("phone-deploy-error-title").innerText(), "This computer can't build Android apps yet");
        const nextStepText = await pane.getByTestId("phone-deploy-error-next").innerText();
        assert.ok(nextStepText.includes("Copy this list"), `Expected non-developer guidance, got: ${nextStepText}`);
        const missingItems = await pane.getByTestId("phone-deploy-missing-list").locator("li").allInnerTexts();
        assert.equal(missingItems.length, 3);
        const copyBtn = pane.getByTestId("phone-deploy-copy-missing-btn");
        await copyBtn.waitFor();
        assert.equal(await copyBtn.innerText(), "Copy list");
        await copyBtn.click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-copy-missing-btn"]')?.textContent === "Copied",
          null,
          { timeout: 3_000 },
        );
        await assertFrameUnchanged(pane, frame1440, "missing-tools 1440");
        await page.setViewportSize({ width: 1085, height: 800 });
        await page.waitForTimeout(80);
        await assertFrameUnchanged(pane, frame1085, "missing-tools 1085");
        await page.setViewportSize({ width: 601, height: 844 });
        await page.waitForTimeout(80);
        await assertFrameUnchanged(pane, frame601, "missing-tools 601");
        const copyBox601 = await pane.getByTestId("phone-deploy-copy-missing-btn").boundingBox();
        assert.ok(copyBox601 && copyBox601.height >= 44, `Copy list button must be >= 44px tall at 601px, got ${JSON.stringify(copyBox601)}`);
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(80);

        await captureShots(page, pane, shotDir, "missing-tools");
        await page.unroute("**/__vibesquad/device/*/deploy", missingHandler);

        // 6. DEPLOY_BUSY (409) for another branch says so directly, gives branch same weight as status, keeps typed branch
        const busyJob = {
          jobId: "dep_busytest01",
          deviceId: "dev_fakeemulator01",
          project: "vibesquad",
          ref: "feature-busy",
          slug: "feature-busy",
          sha: "1234567890abcdef1234567890abcdef12345678",
          target: "x86_64",
          phase: "building",
          reusedApk: false,
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          finishedAt: null,
          code: null,
          error: null,
        };
        const busyPostHandler = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({
              status: 409,
              contentType: "application/json",
              body: JSON.stringify({ code: "DEPLOY_BUSY", error: "a deploy is already running", job: busyJob }),
            });
          }
          return route.continue();
        };
        const busyPollHandler = (route) =>
          route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ job: busyJob }),
          });
        await page.route("**/__vibesquad/device/*/deploy", busyPostHandler);
        await page.route("**/__vibesquad/device/*/deploy/dep_busytest01", busyPollHandler);
        await branchInput.fill("another-branch");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await pane.getByTestId("phone-deploy-busy-notice").waitFor();
        assert.equal(await pane.getByTestId("phone-deploy-error").count(), 0, "DEPLOY_BUSY must show running job, not an error");
        const busyNotice = await pane.getByTestId("phone-deploy-busy-notice").innerText();
        assert.ok(
          busyNotice.includes("Another branch (feature-busy) is already building. Yours hasn't started."),
          `Unexpected busy notice: ${busyNotice}`,
        );
        // Title must not read as user's own, and button must say "Cancel that build"
        assert.equal(await pane.getByTestId("phone-deploy-status").innerText(), "Another build is running…");
        assert.equal(await pane.getByTestId("phone-deploy-cancel-btn").innerText(), "Cancel that build");
        // Typed branch is kept in the input so user can try it afterwards
        assert.equal(await branchInput.inputValue(), "another-branch");
        // Branch name has the same weight as the status
        const weights = await page.evaluate(() => {
          const st = document.querySelector('[data-testid="phone-deploy-status"]');
          const br = document.querySelector('[data-testid="phone-deploy-job-branch"]');
          return {
            statusWeight: st ? Number(getComputedStyle(st).fontWeight) : 0,
            branchWeight: br ? Number(getComputedStyle(br).fontWeight) : 0,
          };
        });
        assert.equal(weights.branchWeight, weights.statusWeight, `Branch weight must match status weight: ${JSON.stringify(weights)}`);
        await assertFrameUnchanged(pane, frame1440, "busy-other-branch 1440");
        await page.setViewportSize({ width: 1085, height: 800 });
        await page.waitForTimeout(80);
        await assertFrameUnchanged(pane, frame1085, "busy-other-branch 1085");
        await page.setViewportSize({ width: 601, height: 844 });
        await page.waitForTimeout(80);
        await assertFrameUnchanged(pane, frame601, "busy-other-branch 601");
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(80);

        await captureShots(page, pane, shotDir, "busy-other-branch");

        await page.unroute("**/__vibesquad/device/*/deploy", busyPostHandler);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_busytest01", busyPollHandler);

        // Confirm real 390px viewport mounts PhoneCockpit (isPhoneShell <= 600px in src/phoneShell.ts) instead of desktop stations
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForTimeout(100);
        assert.equal(await page.getByTestId("phone-pane").count(), 0, "Real 390px viewport switches to PhoneCockpit (<= 600px) so PhonePane is unmounted");
      },
    );
  } finally {
    await srv.close();
  }
});

test("Try a branch: cancel, late poll after cancel, reload during job, double click, and device change with late response", { skip, timeout: 120_000 }, async (t) => {
  let releaseBuild;
  let buildStarted;
  const resetGate = () => {
    const startedP = new Promise((r) => { buildStarted = r; });
    const releaseP = new Promise((r) => { releaseBuild = r; });
    return { startedP, releaseP };
  };
  let gate = resetGate();

  const srv = await startDeployPhoneServer({
    devices: [
      { id: "dev_fakeemulator01", serial: "dev_fakeemulator01", state: "device", kind: "emulator" },
      { id: "dev_fakeemulator02", serial: "dev_fakeemulator02", state: "device", kind: "emulator" },
    ],
    builder: async ({ outDir, signal }) => {
      buildStarted();
      await new Promise((resolve, reject) => {
        if (signal.aborted) return reject(Object.assign(new Error("cancelled"), { code: "CANCELLED" }));
        const onAbort = () => reject(Object.assign(new Error("cancelled"), { code: "CANCELLED" }));
        signal.addEventListener("abort", onAbort, { once: true });
        gate.releaseP.then(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
      const apk = path.join(outDir, "VibeSquad-preview.apk");
      fs.writeFileSync(apk, "fake-apk-bytes");
      return apk;
    },
  });

  try {
    await withBrowserSession(
      {
        signal: t.signal,
        workTimeoutMs: 110_000,
        chromium: pw.chromium,
        exe,
        serve: async () => ({ baseUrl: srv.baseUrl, close: async () => {} }),
      },
      async ({ baseUrl, openPage }) => {
        const { page, context } = await openPage({
          url: `${baseUrl}/?team=vibesquad&focus=1`,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: SHELL_INIT,
          routeHandlers: SHELL_ROUTES,
          defaultTimeout: 10_000,
        });
        await context.addCookies([
          { name: LOCAL_COOKIE, value: srv.cookieValue, url: baseUrl, httpOnly: true, sameSite: "Strict" },
        ]);

        const pane = await openPhoneStation(page);

        // 1. Double click starts only ONE POST /deploy
        let postCount = 0;
        const countPosts = (route) => {
          if (route.request().method() === "POST") postCount++;
          return route.continue();
        };
        await page.route("**/__vibesquad/device/*/deploy", countPosts);
        await pane.getByTestId("phone-deploy-branch-input").fill("master");
        await pane.getByTestId("phone-deploy-start-btn").dblclick();
        await gate.startedP;
        await pane.getByTestId("phone-deploy-progress").waitFor();
        assert.equal(postCount, 1, `Double click must start only 1 deploy, saw ${postCount}`);
        await page.unroute("**/__vibesquad/device/*/deploy", countPosts);

        // 2. Late poll after cancel is ignored and does not flash back to building
        let holdPollResolve;
        let pollInFlightResolve;
        const pollInFlightP = new Promise((r) => { pollInFlightResolve = r; });
        const holdPollP = new Promise((r) => { holdPollResolve = r; });
        let heldOnePoll = false;
        const latePollHandler = async (route) => {
          if (route.request().method() === "GET" && !heldOnePoll) {
            heldOnePoll = true;
            pollInFlightResolve();
            await holdPollP;
            return route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                job: {
                  jobId: "dep_latepoll01",
                  deviceId: "dev_fakeemulator01",
                  project: "vibesquad",
                  ref: "master",
                  slug: "master",
                  sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  target: "x86_64",
                  phase: "building",
                  reusedApk: false,
                  startedAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                  finishedAt: null,
                  code: null,
                  error: null,
                },
              }),
            });
          }
          return route.continue();
        };
        await page.route("**/__vibesquad/device/*/deploy/dep_*", latePollHandler);
        await pollInFlightP;
        // Now click Cancel while the poll is in flight
        await pane.getByTestId("phone-deploy-cancel-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "cancelled",
          null,
          { timeout: 10_000 },
        );
        // Release the stale in-flight poll response returning phase: "building"
        holdPollResolve();
        await page.waitForTimeout(250);
        assert.equal(await pane.getByTestId("phone-deploy-card").getAttribute("data-deploy-state"), "cancelled");
        assert.equal(await pane.getByTestId("phone-deploy-error-title").innerText(), "Build cancelled");
        await page.unroute("**/__vibesquad/device/*/deploy/dep_*", latePollHandler);

        // 3. Reload during an active job picks it back up and polls to completion
        gate = resetGate();
        await pane.getByTestId("phone-deploy-branch-input").fill("master");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await gate.startedP;
        await pane.getByTestId("phone-deploy-progress").waitFor();

        await page.reload();
        const paneAfterReload = await openPhoneStation(page);
        await paneAfterReload.getByTestId("phone-deploy-progress").waitFor();
        assert.equal(await paneAfterReload.getByTestId("phone-deploy-job-branch").innerText(), "master");

        // Finish build -> reloaded pane polls to done
        releaseBuild();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
          null,
          { timeout: 10_000 },
        );
        assert.equal(await paneAfterReload.getByTestId("phone-deploy-result-branch").innerText(), "master");

        // 4. Device change: late GET answer for old device NEVER shows under new device
        let releaseLateOldAnswer;
        const lateOldAnswer = new Promise((r) => { releaseLateOldAnswer = r; });
        let dev1Gets = 0;
        const staleHandler = async (route) => {
          if (route.request().method() === "GET") {
            dev1Gets++;
            if (dev1Gets === 1) {
              await lateOldAnswer;
              return route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                  job: {
                    jobId: "dep_olddev01",
                    deviceId: "dev_fakeemulator01",
                    project: "vibesquad",
                    ref: "stale-branch-from-dev1",
                    slug: "stale-branch-from-dev1",
                    sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    target: "x86_64",
                    phase: "done",
                    reusedApk: false,
                    startedAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                    finishedAt: new Date().toISOString(),
                    code: null,
                    error: null,
                  },
                }),
              });
            }
          }
          return route.continue();
        };
        await page.route("**/__vibesquad/device/dev_fakeemulator01/deploy*", staleHandler);
        await paneAfterReload.getByTestId("phone-device-select").selectOption("dev_fakeemulator02");
        await page.waitForTimeout(80);
        await paneAfterReload.getByTestId("phone-device-select").selectOption("dev_fakeemulator01");
        await page.waitForTimeout(50);
        await paneAfterReload.getByTestId("phone-device-select").selectOption("dev_fakeemulator02");
        await page.waitForTimeout(100);
        releaseLateOldAnswer();
        await page.waitForTimeout(200);
        const cardText = await paneAfterReload.getByTestId("phone-deploy-card").innerText();
        assert.equal(
          cardText.includes("stale-branch-from-dev1"),
          false,
          `Late answer for old device must never show under new device, got: ${cardText}`,
        );
        assert.equal(await paneAfterReload.getByTestId("phone-deploy-card").getAttribute("data-deploy-state"), "idle");
        await page.unroute("**/__vibesquad/device/dev_fakeemulator01/deploy*", staleHandler);
      },
    );
  } finally {
    await srv.close();
  }
});

test("Try a branch polling edge cases: 404 reconcile, 401/403 stop, network loss + recovery, server restart, hidden page, and unmount", { skip, timeout: 120_000 }, async (t) => {
  const srv = await startDeployPhoneServer({ fakeStepDelayMs: 60 });

  try {
    await withBrowserSession(
      {
        signal: t.signal,
        workTimeoutMs: 110_000,
        chromium: pw.chromium,
        exe,
        serve: async () => ({ baseUrl: srv.baseUrl, close: async () => {} }),
      },
      async ({ baseUrl, openPage }) => {
        const { page, context } = await openPage({
          url: `${baseUrl}/?team=vibesquad&focus=1`,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: SHELL_INIT,
          routeHandlers: SHELL_ROUTES,
          defaultTimeout: 10_000,
        });
        await context.addCookies([
          { name: LOCAL_COOKIE, value: srv.cookieValue, url: baseUrl, httpOnly: true, sameSite: "Strict" },
        ]);

        const pane = await openPhoneStation(page);
        const branchInput = pane.getByTestId("phone-deploy-branch-input");
        const startBtn = pane.getByTestId("phone-deploy-start-btn");

        const makeJob = (jobId, phase = "building", extra = {}) => ({
          jobId,
          deviceId: "dev_fakeemulator01",
          project: "vibesquad",
          ref: "master",
          slug: "master",
          sha: "1234567890abcdef1234567890abcdef12345678",
          target: "x86_64",
          phase,
          reusedApk: false,
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          finishedAt: phase === "done" || phase === "failed" ? new Date().toISOString() : null,
          code: null,
          error: null,
          ...extra,
        });

        // 1. Poll 404 -> stops polling, reconciles once from GET /deploy (null), shows plain message, enables Build & open
        let polls404 = 0;
        let reconciles404 = 0;
        const post404 = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ job: makeJob("dep_poll404a") }) });
          }
          if (route.request().method() === "GET") {
            reconciles404++;
            return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ job: null }) });
          }
          return route.continue();
        };
        const get404 = (route) => {
          polls404++;
          return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ code: "NOT_FOUND", error: "job not found" }) });
        };
        await page.route("**/__vibesquad/device/*/deploy", post404);
        await page.route("**/__vibesquad/device/*/deploy/dep_poll404a", get404);
        await branchInput.fill("master");
        await startBtn.click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-error-title"]')?.textContent === "Build is no longer known",
          null,
          { timeout: 5_000 },
        );
        assert.equal(await startBtn.isDisabled(), false, "Build & open must be re-enabled after 404 with no active job");
        assert.equal(reconciles404, 1, "Must reconcile once from GET /deploy on 404");
        const pollsAfter404 = polls404;
        await page.waitForTimeout(1500);
        assert.equal(polls404, pollsAfter404, "Must stop polling after 404");
        await page.unroute("**/__vibesquad/device/*/deploy", post404);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_poll404a", get404);

        // 2. Poll 401/403 -> stops polling, shows sign-in/access message, enables Build & open
        let polls401 = 0;
        const post401 = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ job: makeJob("dep_poll401a") }) });
          }
          return route.continue();
        };
        const get401 = (route) => {
          polls401++;
          return route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "not signed in" }) });
        };
        await page.route("**/__vibesquad/device/*/deploy", post401);
        await page.route("**/__vibesquad/device/*/deploy/dep_poll401a", get401);
        await startBtn.click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-error-title"]')?.textContent === "Sign in to continue",
          null,
          { timeout: 5_000 },
        );
        assert.equal(await startBtn.isDisabled(), false, "Build & open must be re-enabled after 401");
        const pollsAfter401 = polls401;
        await page.waitForTimeout(1500);
        assert.equal(polls401, pollsAfter401, "Must stop polling after 401");
        await page.unroute("**/__vibesquad/device/*/deploy", post401);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_poll401a", get401);

        // 2b. Poll 403 -> stops polling, shows Access refused, enables Build & open
        let polls403 = 0;
        const post403 = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ job: makeJob("dep_poll403a") }) });
          }
          return route.continue();
        };
        const get403 = (route) => {
          polls403++;
          return route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "owner only" }) });
        };
        await page.route("**/__vibesquad/device/*/deploy", post403);
        await page.route("**/__vibesquad/device/*/deploy/dep_poll403a", get403);
        await startBtn.click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-error-title"]')?.textContent === "Access refused",
          null,
          { timeout: 5_000 },
        );
        assert.equal(await startBtn.isDisabled(), false, "Build & open must be re-enabled after 403");
        const pollsAfter403 = polls403;
        await page.waitForTimeout(1500);
        assert.equal(polls403, pollsAfter403, "Must stop polling after 403");
        await page.unroute("**/__vibesquad/device/*/deploy", post403);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_poll403a", get403);

        // 2c. Cancel fails while job keeps running, then later finishes -> shows cancel error while running, then "Opened on the phone"
        let cancelFailPolls = 0;
        const postCancelFail = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ job: makeJob("dep_canfail1") }) });
          }
          return route.continue();
        };
        const cancelFailHandler = (route) =>
          route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "adb busy" }) });
        const getCancelFail = (route) => {
          cancelFailPolls++;
          // First poll after failed cancel is still building; second poll finishes as done
          const phase = cancelFailPolls >= 2 ? "done" : "building";
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ job: makeJob("dep_canfail1", phase) }) });
        };
        await page.route("**/__vibesquad/device/*/deploy", postCancelFail);
        await page.route("**/__vibesquad/device/*/deploy/cancel", cancelFailHandler);
        await page.route("**/__vibesquad/device/*/deploy/dep_canfail1", getCancelFail);
        await startBtn.click();
        await pane.getByTestId("phone-deploy-progress").waitFor();
        await pane.getByTestId("phone-deploy-cancel-btn").click();
        await pane.getByTestId("phone-deploy-cancel-error").waitFor({ timeout: 5_000 });
        const cancelErrText = await pane.getByTestId("phone-deploy-cancel-error").innerText();
        assert.ok(cancelErrText.includes("Could not cancel the build"), `Unexpected cancel error: ${cancelErrText}`);
        // Wait for the job to finish -> cancel error clears and "Opened on the phone" shows
        await pane.getByTestId("phone-deploy-done").waitFor({ timeout: 6_000 });
        assert.equal(await pane.getByTestId("phone-deploy-status").innerText(), "Opened on the phone");
        assert.equal(await pane.getByTestId("phone-deploy-cancel-error").count(), 0);
        await page.unroute("**/__vibesquad/device/*/deploy", postCancelFail);
        await page.unroute("**/__vibesquad/device/*/deploy/cancel", cancelFailHandler);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_canfail1", getCancelFail);

        // 2d. Poll 404 + reconcile 503 fails -> retries with backoff (does NOT treat build as gone), then adopts a different latest job
        let reconcileAttempts = 0;
        const adoptedJob = makeJob("dep_adopted9", "done", { ref: "adopted-branch" });
        const postReconcile = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ job: makeJob("dep_old404x") }) });
          }
          if (route.request().method() === "GET") {
            reconcileAttempts++;
            if (reconcileAttempts === 1) {
              return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "temporary outage" }) });
            }
            return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ job: adoptedJob }) });
          }
          return route.continue();
        };
        const getOld404 = (route) =>
          route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ code: "NOT_FOUND", error: "job not found" }) });
        await page.route("**/__vibesquad/device/*/deploy", postReconcile);
        await page.route("**/__vibesquad/device/*/deploy/dep_old404x", getOld404);
        await startBtn.click();
        await pane.getByTestId("phone-deploy-conn-lost").waitFor({ timeout: 5_000 });
        assert.equal(await pane.getByTestId("phone-deploy-error").count(), 0, "Reconcile 503 must retry, not treat build as gone");
        await pane.getByTestId("phone-deploy-done").waitFor({ timeout: 6_000 });
        assert.equal(await pane.getByTestId("phone-deploy-result-branch").innerText(), "adopted-branch");
        assert.ok(reconcileAttempts >= 2, `Expected reconcile retry then adopt, saw ${reconcileAttempts}`);
        await page.unroute("**/__vibesquad/device/*/deploy", postReconcile);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_old404x", getOld404);

        // 2e. Poll 404 + reconcile 403 -> shows Access refused instead of "no longer known"
        const postReconcile403 = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ job: makeJob("dep_old404y") }) });
          }
          if (route.request().method() === "GET") {
            return route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "owner only" }) });
          }
          return route.continue();
        };
        const getOld404y = (route) =>
          route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ code: "NOT_FOUND", error: "job not found" }) });
        await page.route("**/__vibesquad/device/*/deploy", postReconcile403);
        await page.route("**/__vibesquad/device/*/deploy/dep_old404y", getOld404y);
        await startBtn.click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-error-title"]')?.textContent === "Access refused",
          null,
          { timeout: 5_000 },
        );
        await page.unroute("**/__vibesquad/device/*/deploy", postReconcile403);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_old404y", getOld404y);

        // 2f. Completion auto-scroll respects user scroll: if user scrolls panel down while running, done does NOT yank them back up
        await page.setViewportSize({ width: 1085, height: 800 });
        await page.waitForTimeout(80);
        let userScrollPolls = 0;
        const postUserScroll = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ job: makeJob("dep_uscroll1") }) });
          }
          return route.continue();
        };
        const getUserScroll = (route) => {
          userScrollPolls++;
          const phase = userScrollPolls >= 2 ? "done" : "building";
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ job: makeJob("dep_uscroll1", phase) }) });
        };
        await page.route("**/__vibesquad/device/*/deploy", postUserScroll);
        await page.route("**/__vibesquad/device/*/deploy/dep_uscroll1", getUserScroll);
        await startBtn.click();
        await pane.getByTestId("phone-deploy-progress").waitFor();
        await page.waitForTimeout(200);
        // Simulate user scrolling to the bottom of the panel
        const scrolledTop = await page.evaluate(() => {
          const panel = document.querySelector('[data-testid="phone-panel"]');
          if (!panel) return 0;
          panel.dispatchEvent(new WheelEvent("wheel", { deltaY: 200 }));
          panel.scrollTop = panel.scrollHeight;
          return panel.scrollTop;
        });
        assert.ok(scrolledTop > 0, `Expected panel to scroll down at 1085, got ${scrolledTop}`);
        await pane.getByTestId("phone-deploy-done").waitFor({ timeout: 6_000 });
        await page.waitForTimeout(200);
        const topAfterDone = await page.evaluate(() => document.querySelector('[data-testid="phone-panel"]')?.scrollTop ?? 0);
        assert.ok(
          topAfterDone >= scrolledTop - 4,
          `Panel must not auto-scroll back up after user scrolled it themselves: ${scrolledTop} -> ${topAfterDone}`,
        );
        await page.unroute("**/__vibesquad/device/*/deploy", postUserScroll);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_uscroll1", getUserScroll);
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(60);

        // 3. Network loss then recovery -> shows connection lost, retries with backoff, clears notice on recovery
        let netPollCount = 0;
        const postNet = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ job: makeJob("dep_pollnet1") }) });
          }
          return route.continue();
        };
        const getNet = (route) => {
          netPollCount++;
          if (netPollCount === 1) return route.abort("failed");
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ job: makeJob("dep_pollnet1", "done") }) });
        };
        await page.route("**/__vibesquad/device/*/deploy", postNet);
        await page.route("**/__vibesquad/device/*/deploy/dep_pollnet1", getNet);
        await startBtn.click();
        await pane.getByTestId("phone-deploy-conn-lost").waitFor({ timeout: 5_000 });
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
          null,
          { timeout: 6_000 },
        );
        assert.equal(await pane.getByTestId("phone-deploy-conn-lost").count(), 0, "Connection lost notice must clear on recovery");
        await page.unroute("**/__vibesquad/device/*/deploy", postNet);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_pollnet1", getNet);

        // 4. Server restart (INTERRUPTED) -> stops polling and shows restart message
        const postRestart = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ job: makeJob("dep_restart1") }) });
          }
          return route.continue();
        };
        const getRestart = (route) =>
          route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              job: makeJob("dep_restart1", "failed", { code: "INTERRUPTED", error: "deploy interrupted by server shutdown" }),
            }),
          });
        await page.route("**/__vibesquad/device/*/deploy", postRestart);
        await page.route("**/__vibesquad/device/*/deploy/dep_restart1", getRestart);
        await startBtn.click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-error-title"]')?.textContent === "Stopped when VibeSquad restarted",
          null,
          { timeout: 5_000 },
        );
        await page.unroute("**/__vibesquad/device/*/deploy", postRestart);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_restart1", getRestart);

        // 5. Hidden page (no polling while hidden, resumes on visible) & Unmount (no polling after switching away)
        let visPolls = 0;
        const postVis = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ job: makeJob("dep_vispoll1") }) });
          }
          return route.continue();
        };
        const getVis = (route) => {
          visPolls++;
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ job: makeJob("dep_vispoll1", "building") }) });
        };
        await page.route("**/__vibesquad/device/*/deploy", postVis);
        await page.route("**/__vibesquad/device/*/deploy/dep_vispoll1", getVis);
        await startBtn.click();
        await pane.getByTestId("phone-deploy-progress").waitFor();

        // Hide the page immediately and verify zero polls happen while hidden
        await page.evaluate(() => {
          Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        const pollsWhileHiddenStart = visPolls;
        await page.waitForTimeout(1600);
        assert.equal(visPolls, pollsWhileHiddenStart, "Must not poll while page is hidden");

        // Restore visibility and verify polling resumes
        await page.evaluate(() => {
          Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await page.waitForTimeout(1300);
        assert.ok(visPolls > pollsWhileHiddenStart, "Polling must resume when page becomes visible");

        // Switch away to another station (unmounts PhoneDeployCard) -> verify zero further polls
        const inboxTab = page.locator("#station-tab-inbox");
        if (!(await inboxTab.isVisible())) {
          const more = page.locator("summary.shell-v2-station-more-summary");
          if (await more.isVisible()) await more.click();
        }
        if (await inboxTab.isVisible()) {
          await inboxTab.click();
        } else {
          // Fallback: click the build timeline or wordmark to close station
          await page.getByTestId("shell-v2-wordmark").click();
        }
        await pane.waitFor({ state: "detached", timeout: 5_000 }).catch(() => {});
        const pollsAfterUnmount = visPolls;
        await page.waitForTimeout(1600);
        assert.equal(visPolls, pollsAfterUnmount, "Must not poll after unmount");

        await page.unroute("**/__vibesquad/device/*/deploy", postVis);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_vispoll1", getVis);
      },
    );
  } finally {
    await srv.close();
  }
});
