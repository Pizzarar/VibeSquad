// Browser tests for Phone play station "Try a branch" deploy UI (@and P5b, idea-2868).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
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

function startDeployPhoneServer({ devices, fakeStepDelayMs = 60, builder = null, repoRoot = undefined, wrapHost = null } = {}) {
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

  const baseHost = createFakeDeviceHost({
    width: 144,
    height: 256,
    fps: 10,
    name: "VS Fake Phone",
    leaseRetryMs: [5, 10],
    ...(devices ? { devices } : {}),
  });
  const host = wrapHost ? wrapHost(baseHost) : baseHost;
  const deviceRoutes = createDeviceRoutes({
    getHost: () => host,
    deployOpts: {
      home: tmpHome,
      scratchRoot: tmpScratch,
      fakeStepDelayMs,
      ...(repoRoot ? { repoRoot } : {}),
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
        tmpHome,
        tmpScratch,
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
  ["**/__vibesquad/device/deploy/refs", (r) =>
    r.fulfill({
      json: {
        ok: true,
        app: "VibeSquad",
        repo: "VibeSquad",
        options: [
          { ref: "master", title: "Latest finished work", updatedAt: "2026-12-24T20:00:00Z", landed: true },
          { ref: "unit-and-phone-p5b", title: "Try a branch on the phone", updatedAt: "2026-12-24T20:30:00Z" },
        ],
      },
    })],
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
        assert.ok(descText.includes("VibeSquad Android app") && descText.includes("repo") && descText.includes("several minutes"), `Unexpected description: ${descText}`);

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
        // If auto-scroll on outcome fired right as the narrow single-column view appeared, reset scroll before comparing frame geometry.
        await page.evaluate(() => {
          const body = document.querySelector('[data-testid="phone-pane"] .pp-body');
          if (body) body.scrollTop = 0;
        });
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

        // 2d. Poll 404 + reconcile 503 fails -> retries with backoff (does NOT treat build as gone),
        // then refuses to adopt a DIFFERENT finished job as the result of the 404'd job (H1).
        let reconcileAttempts = 0;
        const staleFinishedJob = makeJob("dep_adopted9", "done", { ref: "old-finished-branch" });
        const postReconcile = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ job: makeJob("dep_old404x") }) });
          }
          if (route.request().method() === "GET") {
            reconcileAttempts++;
            if (reconcileAttempts === 1) {
              return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "temporary outage" }) });
            }
            return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ job: staleFinishedJob }) });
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
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-error-title"]')?.textContent === "Build is no longer known",
          null,
          { timeout: 6_000 },
        );
        assert.equal(await pane.getByTestId("phone-deploy-done").count(), 0, "H1: must never show a different older finished job after 404");
        assert.ok(reconcileAttempts >= 2, `Expected reconcile retry then stop, saw ${reconcileAttempts}`);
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

test("H1/M1/M2/L1/L2/L4 repair regressions: two-server busy state + screenshots, disconnect keeps card mounted, refs endpoint, unreadable 202, first GET errors, 404 active resume", { skip, timeout: 150_000 }, async (t) => {
  const shotDir = process.env.PHONE_DEPLOY_SHOTS_DIR || null;
  const deployModUrl = pathToFileURL(path.join(REPO_ROOT, "server", "device-deploy.mjs")).href;
  const hostModUrl = pathToFileURL(path.join(REPO_ROOT, "server", "device-host.mjs")).href;
  const devId = "dev_fakeemulator01";
  const tmpBase = process.env.VS_TEST_TMPDIR || path.join(os.homedir(), ".cache", "vs-test-tmp", "unit-and-phone-p5b");
  fs.mkdirSync(tmpBase, { recursive: true });
  const tmpRepo = fs.mkdtempSync(path.join(tmpBase, "vs-p5b-repo-"));
  const g = (...a) => execFileSync("git", a, { cwd: tmpRepo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  g("init", "-b", "main");
  g("config", "user.email", "test@example.com");
  g("config", "user.name", "Test");
  fs.writeFileSync(path.join(tmpRepo, "README.md"), "p5b\n");
  g("add", ".");
  g("commit", "-m", "initial");
  g("branch", "old-finished-ref");
  g("branch", "peer-live-ref");
  const srv = await startDeployPhoneServer({ fakeStepDelayMs: 60, repoRoot: tmpRepo });
  const peerDir = fs.mkdtempSync(path.join(srv.tmpHome, "peer-h1-"));
  const readyFile = path.join(peerDir, "ready.json");
  const releaseFile = path.join(peerDir, "release");
  const scriptPath = path.join(peerDir, "peer.mjs");
  let peer = null;

  try {
    // Seed an older finished "done" job on this server before the peer takes the lock.
    await srv.deviceRoutes.deploy.startDeploy({ host: srv.fakeHost, deviceId: devId, ref: "old-finished-ref" });
    const oldDone = await srv.deviceRoutes.deploy.waitForDeploy(devId);
    assert.equal(oldDone.phase, "done");
    assert.equal(oldDone.ref, "old-finished-ref");

    // Spawn a real second Node process holding the cross-server device lock during install.
    fs.writeFileSync(scriptPath, `
      import { existsSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { createDeviceDeployManager } from ${JSON.stringify(deployModUrl)};
      import { computeDeviceKey, loadOrCreateDeviceKeySalt } from ${JSON.stringify(hostModUrl)};
      const mgr = createDeviceDeployManager({
        repoRoot: ${JSON.stringify(tmpRepo)},
        home: ${JSON.stringify(srv.tmpHome)},
        scratchRoot: ${JSON.stringify(srv.tmpScratch)},
        builder: async ({ outDir, target, sha }) => {
          const p = join(outDir, \`VibeSquad-preview-\${target}.apk\`);
          writeFileSync(p, \`APK:\${sha}\`);
          return p;
        },
      });
      let entered;
      const enteredP = new Promise((r) => { entered = r; });
      const host = {
        kind: "fake",
        targetKey: "fake",
        deviceKey(id) { return computeDeviceKey(loadOrCreateDeviceKeySalt(${JSON.stringify(srv.tmpHome)}), "fake", id); },
        async listDevices() { return [{ id: ${JSON.stringify(devId)}, serial: ${JSON.stringify(devId)}, state: "device", kind: "emulator" }]; },
        async install() {
          entered();
          while (!existsSync(${JSON.stringify(releaseFile)})) {
            await new Promise((r) => setTimeout(r, 25));
          }
          return { ok: true, stageCleanup: "ok" };
        },
        async shell() { return { code: 0, stdout: "", stderr: "" }; },
      };
      const job = await mgr.startDeploy({ host, deviceId: ${JSON.stringify(devId)}, ref: "peer-live-ref" });
      await enteredP;
      writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, jobId: job.jobId }));
      await mgr.waitForDeploy(${JSON.stringify(devId)});
    `);
    peer = spawn(process.execPath, [scriptPath], { stdio: "ignore" });
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(readyFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(fs.existsSync(readyFile), "peer server must enter install and write ready.json");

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

        // H1: Real two-server busy state (no deploy endpoint mocks!)
        await page.goto(`${baseUrl}/?team=vibesquad&focus=1`, { waitUntil: "domcontentloaded" });
        const pane = await openPhoneStation(page);
        const deployCard = pane.getByTestId("phone-deploy-card");
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-other-server") === "1",
          null,
          { timeout: 6_000 },
        );
        const busyText = await pane.getByTestId("phone-deploy-busy-notice").innerText();
        assert.ok(busyText.includes("Another VibeSquad server") && busyText.includes("peer-live-ref"), `Unexpected busy text: ${busyText}`);
        assert.equal(await pane.getByTestId("phone-deploy-done").count(), 0, "Must never show old-finished-ref as done while peer holds lock");
        const topText = await pane.getByTestId("phone-deploy-top-status").innerText();
        assert.ok(topText.includes("Other server busy") && !topText.includes("Opened"), `Top status must show busy, got: ${topText}`);
        assert.equal(await pane.getByTestId("phone-deploy-start-btn").isDisabled(), true, "Build & open must be disabled while peer owns lock");
        assert.equal(await pane.getByTestId("phone-deploy-cancel-btn").isDisabled(), true, "Cancel must be disabled for peer-owned deploy");
        assert.ok((await pane.getByTestId("phone-deploy-cancel-btn").innerText()).includes("other server"));

        if (shotDir) {
          fs.mkdirSync(shotDir, { recursive: true });
          await page.waitForTimeout(150);
          await page.screenshot({ path: path.join(shotDir, "busy-other-server-desktop-1440x900.png"), animations: "disabled" });
        }

        // Phone-width (390px container at 601px viewport so desktop PhonePane stays mounted rather than PhoneCockpit) screenshot of the busy state
        await page.setViewportSize({ width: 601, height: 844 });
        const prevPaneStyle = await page.evaluate(() => {
          const el = document.querySelector('[data-testid="phone-pane"]');
          if (!el) return null;
          const prev = { width: el.style.width, maxWidth: el.style.maxWidth, height: el.style.height };
          el.style.width = "390px";
          el.style.maxWidth = "390px";
          el.style.height = "800px";
          return prev;
        });
        await page.waitForTimeout(200);
        const busyCardOverflow = await page.evaluate(() => {
          const card = document.querySelector('[data-testid="phone-deploy-card"]');
          return card ? card.scrollWidth > card.clientWidth + 1 : true;
        });
        assert.equal(busyCardOverflow, false, "Busy card must not overflow horizontally at 390px");
        if (shotDir) {
          await page.evaluate(() => {
            document.querySelector('[data-testid="phone-deploy-card"]')?.scrollIntoView({ block: "center" });
          });
          await page.waitForTimeout(100);
          await page.screenshot({ path: path.join(shotDir, "busy-other-server-phone-390x844.png"), animations: "disabled" });
        }
        await page.evaluate((prev) => {
          const el = document.querySelector('[data-testid="phone-pane"]');
          if (el && prev) {
            el.style.width = prev.width;
            el.style.maxWidth = prev.maxWidth;
            el.style.height = prev.height;
          }
        }, prevPaneStyle);
        await page.setViewportSize({ width: 1440, height: 900 });

        // Release peer -> card finishes with peer-live-ref (never old-finished-ref)
        fs.writeFileSync(releaseFile, "go");
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
          null,
          { timeout: 10_000 },
        );
        assert.equal(await pane.getByTestId("phone-deploy-result-branch").innerText(), "peer-live-ref");

        // M1: Disconnecting keeps PhoneDeployCard mounted so a running build can still be watched and cancelled
        const m1Branch = pane.getByTestId("phone-deploy-branch-input");
        const m1Start = pane.getByTestId("phone-deploy-start-btn");
        let holdBuild;
        const holdP = new Promise((r) => { holdBuild = r; });
        const postSlow = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({
              status: 202,
              contentType: "application/json",
              body: JSON.stringify({
                job: {
                  jobId: "dep_m1keep01",
                  deviceId: devId,
                  ref: "m1-branch",
                  sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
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
        let cancelHit = false;
        const getSlow = (route) =>
          route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              job: {
                jobId: "dep_m1keep01",
                deviceId: devId,
                ref: "m1-branch",
                sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
                phase: cancelHit ? "cancelled" : "building",
                reusedApk: false,
                startedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                finishedAt: cancelHit ? new Date().toISOString() : null,
                code: cancelHit ? "CANCELLED" : null,
                error: cancelHit ? "deploy cancelled" : null,
              },
            }),
          });
        const cancelRoute = (route) => {
          cancelHit = true;
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              job: {
                jobId: "dep_m1keep01",
                deviceId: devId,
                ref: "m1-branch",
                sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
                phase: "cancelled",
                reusedApk: false,
                startedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                finishedAt: new Date().toISOString(),
                code: "CANCELLED",
                error: "deploy cancelled",
              },
            }),
          });
        };
        await page.route("**/__vibesquad/device/*/deploy", postSlow);
        await page.route("**/__vibesquad/device/*/deploy/dep_m1keep01", getSlow);
        await page.route("**/__vibesquad/device/*/deploy/cancel", cancelRoute);
        await m1Branch.fill("m1-branch");
        await m1Start.click();
        await pane.getByTestId("phone-deploy-progress").waitFor();
        await pane.getByTestId("phone-disconnect-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "ended",
          null,
          { timeout: 5_000 },
        );
        // Card stays mounted with same job and working Cancel button!
        assert.equal(await pane.getByTestId("phone-deploy-progress").isVisible(), true, "Deploy progress must stay visible after Disconnect");
        assert.equal(await pane.getByTestId("phone-deploy-job-branch").innerText(), "m1-branch");
        await pane.getByTestId("phone-deploy-cancel-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "cancelled",
          null,
          { timeout: 5_000 },
        );
        assert.equal(cancelHit, true, "Cancel must work while disconnected");
        holdBuild?.();
        void holdP;
        await page.unroute("**/__vibesquad/device/*/deploy", postSlow);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_m1keep01", getSlow);
        await page.unroute("**/__vibesquad/device/*/deploy/cancel", cancelRoute);

        // H1 extra: if cancel ever gets 409 NO_ACTIVE_DEPLOY while tracking an active job, cancel must NOT be reported as done
        const postNoAct = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({
              status: 202,
              contentType: "application/json",
              body: JSON.stringify({
                job: {
                  jobId: "dep_h1noact1",
                  deviceId: devId,
                  ref: "peer-race-branch",
                  sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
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
        const getNoAct = (route) =>
          route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              job: {
                jobId: "dep_h1noact1",
                deviceId: devId,
                ref: "peer-race-branch",
                sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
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
        const cancelNoAct = (route) =>
          route.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({ code: "NO_ACTIVE_DEPLOY", error: "no deploy in progress for this device", job: oldDone }),
          });
        await page.route("**/__vibesquad/device/*/deploy", postNoAct);
        await page.route("**/__vibesquad/device/*/deploy/dep_h1noact1", getNoAct);
        await page.route("**/__vibesquad/device/*/deploy/cancel", cancelNoAct);
        await m1Branch.fill("peer-race-branch");
        await m1Start.click();
        await pane.getByTestId("phone-deploy-cancel-btn").click();
        await pane.getByTestId("phone-deploy-cancel-error").waitFor({ timeout: 5_000 });
        assert.equal(await pane.getByTestId("phone-deploy-done").count(), 0, "NO_ACTIVE_DEPLOY must never adopt old done job");
        assert.ok((await pane.getByTestId("phone-deploy-cancel-error").innerText()).includes("not cancelled here"));
        await page.unroute("**/__vibesquad/device/*/deploy", postNoAct);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_h1noact1", getNoAct);
        await page.unroute("**/__vibesquad/device/*/deploy/cancel", cancelNoAct);

        // L4: after a 404 on poll, if GET /deploy returns the SAME job still active, resume polling and complete
        let l4PollCount = 0;
        const postL4 = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({
              status: 202,
              contentType: "application/json",
              body: JSON.stringify({
                job: {
                  jobId: "dep_l4resume1",
                  deviceId: devId,
                  ref: "l4-branch",
                  sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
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
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              job: {
                jobId: "dep_l4resume1",
                deviceId: devId,
                ref: "l4-branch",
                sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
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
        };
        const getL4 = (route) => {
          l4PollCount++;
          if (l4PollCount === 1) {
            return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ code: "NOT_FOUND", error: "transient 404" }) });
          }
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              job: {
                jobId: "dep_l4resume1",
                deviceId: devId,
                ref: "l4-branch",
                sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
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
        };
        await page.route("**/__vibesquad/device/*/deploy", postL4);
        await page.route("**/__vibesquad/device/*/deploy/dep_l4resume1", getL4);
        await m1Branch.fill("l4-branch");
        await m1Start.click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
          null,
          { timeout: 6_000 },
        );
        assert.ok(l4PollCount >= 2, "Must resume polling after 404 when GET /deploy returns same active job");
        assert.equal(await pane.getByTestId("phone-deploy-result-branch").innerText(), "l4-branch");
        await page.unroute("**/__vibesquad/device/*/deploy", postL4);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_l4resume1", getL4);

        // L1: 202 with an unreadable job shows an error and re-checks GET /deploy
        let l1GetRechecks = 0;
        const postBad202 = (route) => {
          if (route.request().method() === "POST") {
            return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ job: { unreadable: true } }) });
          }
          l1GetRechecks++;
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ job: null }) });
        };
        await page.route("**/__vibesquad/device/*/deploy", postBad202);
        await m1Branch.fill("bad-202-branch");
        await m1Start.click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-error-title"]')?.textContent === "Could not read the server's reply",
          null,
          { timeout: 5_000 },
        );
        await page.waitForTimeout(200);
        assert.ok(l1GetRechecks >= 1, "Unreadable 202 must trigger GET /deploy re-check");
        await page.unroute("**/__vibesquad/device/*/deploy", postBad202);
      },
    );

    // L2 + M2: fresh load tests (403 stops without retry; 503 retries and recovers; refs come from /device/deploy/refs, never /try-builds)
    await withBrowserSession(
      {
        signal: t.signal,
        workTimeoutMs: 60_000,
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
        let tryBuildsHit = false;
        let refsHit = false;
        let l2Calls = 0;
        await page.route(/\/__vibesquad\/try-builds(?:\?|$)/, (r) => {
          tryBuildsHit = true;
          return r.fulfill({ json: { ok: true, options: [{ ref: "wrong-project-branch", title: "Wrong" }] } });
        });
        await page.route("**/__vibesquad/device/deploy/refs", (r) => {
          refsHit = true;
          return r.fulfill({ json: { ok: true, app: "VibeSquad", repo: "DeployRepo", options: [{ ref: "deploy-repo-branch", title: "Right" }] } });
        });
        await page.route("**/__vibesquad/device/*/deploy", (r) => {
          l2Calls++;
          return r.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "owner only" }) });
        });

        await page.goto(`${baseUrl}/?team=vibesquad&focus=1`, { waitUntil: "domcontentloaded" });
        const pane = await openPhoneStation(page);
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-error-title"]')?.textContent === "Access refused",
          null,
          { timeout: 5_000 },
        );
        await page.waitForTimeout(2500);
        assert.equal(l2Calls, 1, "Initial GET 403 must NOT retry");
        assert.equal(refsHit, true, "Must fetch refs from /__vibesquad/device/deploy/refs");
        assert.equal(tryBuildsHit, false, "Must NOT fetch suggestions from /__vibesquad/try-builds");
        const desc = await pane.getByTestId("phone-deploy-desc").innerText();
        assert.ok(desc.includes("DeployRepo") && desc.includes("VibeSquad Android app"), `Desc must name repo and app: ${desc}`);

        // Fresh page: first GET 503 retries and recovers on 200
        await page.unroute("**/__vibesquad/device/*/deploy");
        let retryCalls = 0;
        await page.route("**/__vibesquad/device/*/deploy", (r) => {
          retryCalls++;
          if (retryCalls === 1) {
            return r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "temp unavailable" }) });
          }
          return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ job: null }) });
        });
        await page.goto(`${baseUrl}/?team=vibesquad&focus=1`, { waitUntil: "domcontentloaded" });
        const pane2 = await openPhoneStation(page);
        await pane2.getByTestId("phone-deploy-conn-lost").waitFor({ timeout: 5_000 });
        await page.waitForFunction(
          () => !document.querySelector('[data-testid="phone-deploy-conn-lost"]'),
          null,
          { timeout: 6_000 },
        );
        assert.ok(retryCalls >= 2, "Initial GET 503 must retry and recover");

        // idea-3681: Stale card Cancel sends its jobId, receives 409 JOB_MISMATCH, keeps newer build running, and updates card
        await page.unroute("**/__vibesquad/device/*/deploy");
        const staleJob = {
          jobId: "dep_stale3681",
          deviceId: devId,
          ref: "stale-branch",
          sha: "1111111111111111111111111111111111111111",
          phase: "building",
          reusedApk: false,
          startedAt: new Date(Date.now() - 5000).toISOString(),
          updatedAt: new Date(Date.now() - 5000).toISOString(),
          finishedAt: null,
          code: null,
          error: null,
        };
        const newerJob = {
          jobId: "dep_newer3681",
          deviceId: devId,
          ref: "newer-branch",
          sha: "2222222222222222222222222222222222222222",
          phase: "building",
          reusedApk: false,
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          finishedAt: null,
          code: null,
          error: null,
        };
        let cancelBodySeen = null;
        await page.route("**/__vibesquad/device/*/deploy", (r) =>
          r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ job: staleJob }) }),
        );
        await page.route("**/__vibesquad/device/*/deploy/dep_stale3681", (r) =>
          r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ job: staleJob }) }),
        );
        await page.route("**/__vibesquad/device/*/deploy/dep_newer3681", (r) =>
          r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ job: newerJob }) }),
        );
        await page.route("**/__vibesquad/device/*/deploy/cancel", (r) => {
          cancelBodySeen = JSON.parse(r.request().postData() || "{}");
          return r.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({
              code: "JOB_MISMATCH",
              error: "a newer build is now running for this device and was not cancelled",
              job: newerJob,
            }),
          });
        });

        await page.goto(`${baseUrl}/?team=vibesquad&focus=1`, { waitUntil: "domcontentloaded" });
        const pane3 = await openPhoneStation(page);
        await pane3.getByTestId("phone-deploy-progress").waitFor({ timeout: 5_000 });
        assert.equal(await pane3.getByTestId("phone-deploy-job-branch").innerText(), "stale-branch");
        await pane3.getByTestId("phone-deploy-cancel-btn").click();
        await pane3.getByTestId("phone-deploy-cancel-error").waitFor({ timeout: 5_000 });
        assert.deepEqual(cancelBodySeen, { jobId: "dep_stale3681" }, "Cancel must send the shown jobId");
        assert.equal(await pane3.getByTestId("phone-deploy-job-branch").innerText(), "newer-branch", "Card must adopt newer job");
        assert.equal(await pane3.getByTestId("phone-deploy-card").getAttribute("data-deploy-state"), "building", "Newer build must stay running");
        const mismatchText = await pane3.getByTestId("phone-deploy-cancel-error").innerText();
        assert.match(mismatchText, /newer build is now running and was not cancelled/i);

        // idea-3686: Peer lock with job:null releases -> card adopts peer's finished result (never returns silently)
        await page.unroute("**/__vibesquad/device/*/deploy");
        await page.unroute("**/__vibesquad/device/*/deploy/dep_stale3681");
        await page.unroute("**/__vibesquad/device/*/deploy/dep_newer3681");
        await page.unroute("**/__vibesquad/device/*/deploy/cancel");
        let peerPollCount = 0;
        const peerFinishedJob = {
          jobId: "dep_peerfin01",
          deviceId: devId,
          ref: "peer-finished-branch",
          sha: "3333333333333333333333333333333333333333",
          phase: "done",
          reusedApk: false,
          startedAt: new Date(Date.now() - 2000).toISOString(),
          updatedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          code: null,
          error: null,
        };
        await page.route("**/__vibesquad/device/*/deploy", (r) => {
          peerPollCount++;
          if (peerPollCount <= 1) {
            return r.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ job: null, busy: true, otherServer: true }),
            });
          }
          return r.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ job: peerFinishedJob }),
          });
        });
        await page.goto(`${baseUrl}/?team=vibesquad&focus=1`, { waitUntil: "domcontentloaded" });
        const pane4 = await openPhoneStation(page);
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
          null,
          { timeout: 6_000 },
        );
        assert.equal(await pane4.getByTestId("phone-deploy-result-branch").innerText(), "peer-finished-branch");
        assert.ok(peerPollCount >= 2, "Must poll until peer lock clears and adopt finished job");
      },
    );
  } finally {
    if (peer) {
      try { peer.kill("SIGKILL"); } catch {}
    }
    await srv.close();
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("idea-3688 scrolling leftovers: Tab focus clear of pinned heading at 390/601/900 and More below cue visible at 1085x520 for done/failed", { skip, timeout: 120_000 }, async (t) => {
  const srv = await startDeployPhoneServer({ fakeStepDelayMs: 20 });
  const shotDir = process.env.PHONE_SCROLL_SHOTS_DIR || null;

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

        // Trigger a failed build so the Details button is present (real Tab target in the deploy card).
        await branchInput.fill("fake/fail-building");
        await startBtn.click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "failed",
          null,
          { timeout: 10_000 },
        );

        // 1. Tab forward and Shift+Tab backward through every enabled control inside phone-panel
        // at 390x844 (390px container inside 601px viewport so PhonePane stays mounted), 601x900, and 900x420.
        const viewports = [
          { label: "390x844", vp: { width: 601, height: 844 }, paneW: "390px" },
          { label: "601x900", vp: { width: 601, height: 900 }, paneW: null },
          { label: "900x420", vp: { width: 900, height: 420 }, paneW: null },
        ];

        const waitFramesLocal = (count = 2) =>
          page.evaluate(
            (n) =>
              new Promise((resolve) => {
                let left = n;
                const step = () => {
                  if (--left <= 0) resolve();
                  else requestAnimationFrame(step);
                };
                requestAnimationFrame(step);
              }),
            count,
          );

        for (const { label, vp, paneW } of viewports) {
          await page.setViewportSize(vp);
          await page.waitForFunction(
            ({ width, height }) => window.innerWidth === width && window.innerHeight === height,
            vp,
            { timeout: 5_000 },
          );
          await page.evaluate((w) => {
            const el = document.querySelector('[data-testid="phone-pane"]');
            if (!el) return;
            el.style.width = w || "";
            el.style.maxWidth = w || "";
            const body = document.querySelector(".pp-body");
            const panel = document.querySelector('[data-testid="phone-panel"]');
            if (body) body.scrollTop = 0;
            if (panel) panel.scrollTop = 0;
          }, paneW);
          await waitFramesLocal(2);

          const checkFocusedVisible = async (direction) => {
            const step = await page.evaluate(() => {
              const active = document.activeElement;
              const panel = document.querySelector('[data-testid="phone-panel"]');
              if (!active || !panel || !panel.contains(active)) return { outside: true };
              const body = document.querySelector(".pp-body");
              const panelStyle = getComputedStyle(panel);
              const scroller =
                (panelStyle.overflowY === "auto" || panelStyle.overflowY === "scroll") && panel.clientHeight > 0
                  ? panel
                  : body;
              const sr = scroller.getBoundingClientRect();
              const ar = active.getBoundingClientRect();
              const head = document.querySelector('[data-testid="phone-deploy-card"] > .pp-card-head');
              const hs = head ? getComputedStyle(head) : null;
              const hr = head ? head.getBoundingClientRect() : null;
              const isSticky = Boolean(hs && (hs.position === "sticky" || hs.position === "-webkit-sticky"));
              const isPinned = Boolean(
                isSticky &&
                hr &&
                hr.top <= sr.top + 1 &&
                hr.bottom > sr.top &&
                hr.bottom < sr.bottom,
              );
              const overlapsPinnedHead =
                isPinned &&
                active !== head &&
                !head.contains(active) &&
                ar.left < hr.right - 0.5 &&
                ar.right > hr.left + 0.5 &&
                ar.top < hr.bottom - 0.5 &&
                ar.bottom > hr.top + 0.5;
              const clippedTop = ar.top < sr.top - 1;
              const clippedBottom = ar.bottom > sr.bottom + 1;
              return {
                outside: false,
                testId: active.getAttribute("data-testid") || active.tagName,
                activeTop: Math.round(ar.top * 10) / 10,
                activeBottom: Math.round(ar.bottom * 10) / 10,
                scrollerTop: Math.round(sr.top * 10) / 10,
                scrollerBottom: Math.round(sr.bottom * 10) / 10,
                headBottom: hr ? Math.round(hr.bottom * 10) / 10 : null,
                isPinned,
                overlapsPinnedHead,
                clippedTop,
                clippedBottom,
              };
            });
            if (step.outside) return null;
            assert.equal(
              step.overlapsPinnedHead,
              false,
              `${label} (${direction}): ${step.testId} overlaps pinned heading: ${JSON.stringify(step)}`,
            );
            assert.equal(
              step.clippedTop || step.clippedBottom,
              false,
              `${label} (${direction}): ${step.testId} is clipped outside scroller: ${JSON.stringify(step)}`,
            );
            return step.testId;
          };

          // Forward Tab through every control in phone-panel starting from phone-screen-frame.
          const totalControls = await page.evaluate(() =>
            document.querySelectorAll('[data-testid="phone-panel"] button:not(:disabled), [data-testid="phone-panel"] input:not(:disabled)').length,
          );
          assert.ok(totalControls >= 8, `${label}: expected >= 8 enabled controls, got ${totalControls}`);
          await pane.getByTestId("phone-screen-frame").focus();
          const forwardSeen = [];
          for (let i = 0; i < totalControls + 2; i++) {
            await page.keyboard.press("Tab");
            await waitFramesLocal(2);
            const id = await checkFocusedVisible("Tab");
            if (!id) break;
            forwardSeen.push(id);
          }
          assert.equal(forwardSeen.length, totalControls, `${label} (Tab): expected to visit all ${totalControls} controls, saw ${JSON.stringify(forwardSeen)}`);

          // Backward Shift+Tab from the bottom of the panel (where heading is pinned at narrow widths).
          await page.evaluate(() => {
            const body = document.querySelector(".pp-body");
            const panel = document.querySelector('[data-testid="phone-panel"]');
            const panelStyle = getComputedStyle(panel);
            const scroller =
              (panelStyle.overflowY === "auto" || panelStyle.overflowY === "scroll") && panel.clientHeight > 0
                ? panel
                : body;
            if (scroller) scroller.scrollTop = scroller.scrollHeight;
            const controls = Array.from(
              document.querySelectorAll('[data-testid="phone-panel"] button:not(:disabled), [data-testid="phone-panel"] input:not(:disabled)'),
            );
            controls[controls.length - 1]?.focus();
          });
          await waitFramesLocal(2);
          const backwardSeen = [];
          const lastCheck = await checkFocusedVisible("Shift+Tab");
          if (lastCheck) backwardSeen.push(lastCheck);
          for (let i = 0; i < totalControls + 2; i++) {
            await page.keyboard.press("Shift+Tab");
            await waitFramesLocal(2);
            const id = await checkFocusedVisible("Shift+Tab");
            if (!id) break;
            backwardSeen.push(id);
          }
          assert.equal(backwardSeen.length, totalControls, `${label} (Shift+Tab): expected to visit all ${totalControls} controls, saw ${JSON.stringify(backwardSeen)}`);
        }

        // 2. Item 3: at 1085x520, "More below" cue is visibly rendered above the shell dock for both failed and done builds.
        await page.evaluate(() => {
          const el = document.querySelector('[data-testid="phone-pane"]');
          if (el) {
            el.style.width = "";
            el.style.maxWidth = "";
          }
        });
        await page.setViewportSize({ width: 1085, height: 520 });
        await page.waitForFunction(() => window.innerWidth === 1085 && window.innerHeight === 520, null, { timeout: 5_000 });
        await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="phone-panel-scroll-cue"]')), null, { timeout: 5_000 });
        await waitFramesLocal(2);

        const assertCueVisibleAt1085 = async (stateLabel) => {
          const res = await page.evaluate(() => {
            const panel = document.querySelector('[data-testid="phone-panel"]');
            const center = document.querySelector(".shell-v2-cockpit-center");
            const dock = document.querySelector(".shell-v2-right-stack");
            const cue = document.querySelector('[data-testid="phone-panel-scroll-cue"]');
            if (!panel || !center || !cue) {
              return { ok: false, reason: "missing panel/center/cue", hasCue: Boolean(cue) };
            }
            const cr = cue.getBoundingClientRect();
            const ctr = center.getBoundingClientRect();
            const dr = dock ? dock.getBoundingClientRect() : null;
            return {
              ok: true,
              text: cue.textContent?.trim(),
              remaining: panel.scrollHeight - panel.clientHeight - panel.scrollTop,
              cueTop: Math.round(cr.top * 10) / 10,
              cueBottom: Math.round(cr.bottom * 10) / 10,
              centerTop: Math.round(ctr.top * 10) / 10,
              centerBottom: Math.round(ctr.bottom * 10) / 10,
              dockTop: dr ? Math.round(dr.top * 10) / 10 : null,
            };
          });
          assert.equal(res.ok, true, `1085x520 ${stateLabel}: ${JSON.stringify(res)}`);
          assert.ok(res.remaining > 8, `1085x520 ${stateLabel}: expected more content below, got ${JSON.stringify(res)}`);
          assert.equal(res.text, "More below ↓", `1085x520 ${stateLabel}: expected existing cue text`);
          assert.ok(
            res.cueTop >= res.centerTop - 1 && res.cueBottom <= res.centerBottom + 1,
            `1085x520 ${stateLabel}: scroll cue must fit inside cockpit center without clipping: ${JSON.stringify(res)}`,
          );
          if (res.dockTop !== null) {
            assert.ok(
              res.cueBottom <= res.dockTop + 1,
              `1085x520 ${stateLabel}: scroll cue must sit above shell dock: ${JSON.stringify(res)}`,
            );
          }
          // Cue hides at scroll end.
          await assertCueHiddenAtScrollEnd(page, `1085x520 ${stateLabel}`);
        };

        await assertCueVisibleAt1085("failed");

        // Switch to done build and verify again at 1085x520.
        await branchInput.fill("master");
        await startBtn.click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
          null,
          { timeout: 10_000 },
        );
        await page.waitForFunction(
          () => {
            const p = document.querySelector('[data-testid="phone-panel"]');
            const c = document.querySelector('[data-testid="phone-panel-scroll-cue"]');
            return Boolean(p && c && p.scrollHeight - p.clientHeight - p.scrollTop > 8);
          },
          null,
          { timeout: 5_000 },
        );
        await waitFramesLocal(2);
        await assertCueVisibleAt1085("done");

        // 3. Optional light & dark screenshots at 390x844, 900x420, and 1085x520.
        if (shotDir) {
          fs.mkdirSync(shotDir, { recursive: true });
          const shotSpecs = [
            { tag: "390x844", vp: { width: 601, height: 844 }, paneW: "390px" },
            { tag: "900x420", vp: { width: 900, height: 420 }, paneW: null },
            { tag: "1085x520", vp: { width: 1085, height: 520 }, paneW: null },
          ];
          for (const theme of ["dark", "light"]) {
            await page.evaluate((th) => document.documentElement.setAttribute("data-theme", th), theme);
            for (const spec of shotSpecs) {
              await page.setViewportSize(spec.vp);
              await page.waitForFunction(
                ({ width, height }) => window.innerWidth === width && window.innerHeight === height,
                spec.vp,
                { timeout: 5_000 },
              );
              await page.evaluate((w) => {
                const el = document.querySelector('[data-testid="phone-pane"]');
                if (!el) return;
                el.style.width = w || "";
                el.style.maxWidth = w || "";
                const body = document.querySelector(".pp-body");
                const panel = document.querySelector('[data-testid="phone-panel"]');
                if (body) body.scrollTop = 0;
                if (panel) panel.scrollTop = 0;
              }, spec.paneW);
              await waitFramesLocal(2);
              if (spec.tag === "390x844") {
                // Focus the branch input via Shift+Tab from below so the pinned heading + focus clearance show clearly.
                await page.evaluate(() => {
                  const body = document.querySelector(".pp-body");
                  if (body) body.scrollTop = body.scrollHeight;
                  const controls = Array.from(
                    document.querySelectorAll('[data-testid="phone-panel"] button:not(:disabled), [data-testid="phone-panel"] input:not(:disabled)'),
                  );
                  controls[controls.length - 1]?.focus();
                });
                await page.keyboard.press("Shift+Tab");
                await pane.getByTestId("phone-deploy-start-btn").focus();
                await page.waitForFunction(
                  () => document.activeElement?.getAttribute("data-testid") === "phone-deploy-start-btn",
                  null,
                  { timeout: 5_000 },
                );
                await waitFramesLocal(2);
              }
              await page.screenshot({
                path: path.join(shotDir, `phone-scroll-${spec.tag}-${theme}.png`),
                animations: "disabled",
              });
            }
          }
          await page.evaluate(() => {
            document.documentElement.setAttribute("data-theme", "dark");
            const el = document.querySelector('[data-testid="phone-pane"]');
            if (el) {
              el.style.width = "";
              el.style.maxWidth = "";
            }
          });
        }
      },
    );
  } finally {
    await srv.close();
  }
});

test("idea-3688 short stacked windows: >=100px visible scroller, cue/Details/result clear of heading and dock, wheel/Tab, idea-3699 dynamic scroll-padding", { skip, timeout: 150_000 }, async (t) => {
  const srv = await startDeployPhoneServer({ fakeStepDelayMs: 25 });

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
        const measureShortWindow = (page) =>
          page.evaluate(() => {
            const q = (s) => document.querySelector(s);
            const r = (el) => {
              if (!el) return null;
              const b = el.getBoundingClientRect();
              return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, height: b.height, width: b.width };
            };
            const center = q(".shell-v2-cockpit-center");
            const dock = q(".shell-v2-right-stack");
            const panel = q('[data-testid="phone-panel"]');
            const head = q('[data-testid="phone-deploy-card"] > .pp-card-head');
            const cue = q('[data-testid="phone-panel-scroll-cue"]');
            const res = q('[data-testid="phone-deploy-done"], [data-testid="phone-deploy-error"]');
            const detailsBtn = q('[data-testid="phone-deploy-details-btn"]');
            const statusLine = q('[data-testid="phone-deploy-status"], [data-testid="phone-deploy-error-title"]');

            const ctrR = r(center);
            const dockR = r(dock);
            const scR = r(panel);
            const headR = r(head);
            const cueR = r(cue);
            const resR = r(res);
            const btnR = r(detailsBtn);
            const stR = r(statusLine);

            const clipTop = Math.max(0, ctrR ? ctrR.top : 0);
            const clipBottom = Math.min(innerHeight, ctrR ? ctrR.bottom : innerHeight, dockR ? dockR.top : innerHeight);
            const visScTop = scR ? Math.max(scR.top, clipTop) : 0;
            const visScBottom = scR ? Math.min(scR.bottom, clipBottom) : 0;
            const visScH = scR ? Math.max(0, visScBottom - visScTop) : 0;
            const overlaps = (a, b) =>
              Boolean(a && b && a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5);

            return {
              vw: innerWidth,
              vh: innerHeight,
              docScrollW: document.documentElement.scrollWidth,
              panelH: scR ? Math.round(scR.height) : 0,
              panelCH: panel ? panel.clientHeight : 0,
              panelSH: panel ? panel.scrollHeight : 0,
              panelST: panel ? Math.round(panel.scrollTop) : 0,
              visScTop: Math.round(visScTop),
              visScBottom: Math.round(visScBottom),
              visScH: Math.round(visScH),
              clipTop: Math.round(clipTop),
              clipBottom: Math.round(clipBottom),
              centerSW: center ? center.scrollWidth : 0,
              centerCW: center ? center.clientWidth : 0,
              panelSW: panel ? panel.scrollWidth : 0,
              panelCW: panel ? panel.clientWidth : 0,
              dockTop: dockR ? Math.round(dockR.top) : null,
              hasCue: Boolean(cue),
              cueText: cue ? cue.textContent?.trim() : null,
              cueR: cueR ? { top: Math.round(cueR.top), bottom: Math.round(cueR.bottom) } : null,
              cueInCenterAndAboveDock: cueR ? cueR.top >= clipTop - 1 && cueR.bottom <= clipBottom + 1 : false,
              cueOverHead: overlaps(cueR, headR),
              headR: headR ? { top: Math.round(headR.top), bottom: Math.round(headR.bottom) } : null,
              btnR: btnR ? { top: Math.round(btnR.top), bottom: Math.round(btnR.bottom) } : null,
              btnVisible: btnR ? btnR.top >= visScTop - 1 && btnR.bottom <= visScBottom + 1 && !overlaps(btnR, cueR) : false,
              resTopVisible: resR ? resR.top >= visScTop - 1 && resR.top <= visScBottom - 12 : false,
              firstLineVisible: stR ? stR.top >= visScTop - 1 && stR.bottom <= visScBottom + 1 && !overlaps(stR, cueR) : false,
            };
          });

        const waitScrollSettled = (page) =>
          page.evaluate(
            () =>
              new Promise((resolve) => {
                const pos = () => {
                  const p = document.querySelector('[data-testid="phone-panel"]');
                  const c = document.querySelector(".shell-v2-cockpit-center");
                  return `${p ? Math.round(p.scrollTop) : 0}:${c ? Math.round(c.scrollTop) : 0}`;
                };
                let last = pos();
                let sawChange = false;
                let stable = 0;
                let frames = 0;
                const start = performance.now();
                const tick = () => {
                  frames++;
                  const cur = pos();
                  if (cur !== last) {
                    sawChange = true;
                    last = cur;
                    stable = 0;
                  } else if (frames >= 3) {
                    stable++;
                  }
                  if ((sawChange && stable >= 5) || (!sawChange && stable >= 12) || performance.now() - start > 2000) {
                    resolve();
                    return;
                  }
                  requestAnimationFrame(tick);
                };
                requestAnimationFrame(tick);
              }),
          );

        const waitFrames = (page, count = 2) =>
          page.evaluate(
            (n) =>
              new Promise((resolve) => {
                let left = n;
                const step = () => {
                  if (--left <= 0) resolve();
                  else requestAnimationFrame(step);
                };
                requestAnimationFrame(step);
              }),
            count,
          );

        const sizes = [
          { width: 1085, height: 520 },
          { width: 900, height: 500 },
          { width: 1085, height: 480 },
        ];

        for (const theme of ["dark", "light"]) {
          const { page, context } = await openPage({
            url: `${baseUrl}/?team=vibesquad&focus=1`,
            contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: theme },
            initScript: SHELL_INIT.replace('"vs.theme", "dark"', `"vs.theme", "${theme}"`),
            routeHandlers: SHELL_ROUTES,
            defaultTimeout: 10_000,
          });
          await context.addCookies([
            { name: LOCAL_COOKIE, value: srv.cookieValue, url: baseUrl, httpOnly: true, sameSite: "Strict" },
          ]);
          await page.evaluate((th) => document.documentElement.setAttribute("data-theme", th), theme);
          const pane = await openPhoneStation(page);

          for (const vp of sizes) {
            const label = `${theme} ${vp.width}x${vp.height}`;
            await page.setViewportSize(vp);
            await page.waitForFunction(
              ({ width, height }) => window.innerWidth === width && window.innerHeight === height,
              vp,
              { timeout: 5_000 },
            );
            await page.evaluate(() => {
              const c = document.querySelector(".shell-v2-cockpit-center");
              const p = document.querySelector('[data-testid="phone-panel"]');
              if (c) c.scrollTop = 0;
              if (p) p.scrollTop = 0;
            });
            await waitFrames(page, 2);

            // Failed build auto-scroll: Details button, cue, and >=100px visible scroller area clear of dock and heading.
            await pane.getByTestId("phone-deploy-branch-input").fill("fake/fail-building");
            await pane.getByTestId("phone-deploy-start-btn").click();
            await page.waitForFunction(
              () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "failed",
              null,
              { timeout: 10_000 },
            );
            await waitScrollSettled(page);

            const failM = await measureShortWindow(page);
            assert.ok(failM.visScH >= 100, `${label} failed: expected visible scroller >= 100px after dock clip, got ${JSON.stringify(failM)}`);
            assert.equal(failM.hasCue, true, `${label} failed: expected scroll cue`);
            assert.equal(failM.cueText, "More below ↓", `${label} failed: unexpected cue text`);
            assert.equal(failM.cueInCenterAndAboveDock, true, `${label} failed: cue must be visible inside centre above dock: ${JSON.stringify(failM)}`);
            assert.equal(failM.cueOverHead, false, `${label} failed: cue overlaps heading: ${JSON.stringify(failM)}`);
            assert.equal(failM.btnVisible, true, `${label} failed: Details button must be fully visible clear of heading/cue/dock: ${JSON.stringify(failM)}`);
            assert.ok(failM.docScrollW <= failM.vw + 1, `${label} failed: horizontal page overflow: ${JSON.stringify(failM)}`);
            assert.ok(failM.panelSW <= failM.panelCW + 1, `${label} failed: horizontal panel overflow: ${JSON.stringify(failM)}`);
            assert.ok(failM.centerSW <= failM.centerCW + 1, `${label} failed: horizontal centre overflow: ${JSON.stringify(failM)}`);

            // Wheel scroll reaches the exact end of .pp-panel and hides the cue.
            const panelBox = await pane.getByTestId("phone-panel").boundingBox();
            assert.ok(panelBox && panelBox.height >= 100, `${label}: panel box too short: ${JSON.stringify(panelBox)}`);
            await page.mouse.move(panelBox.x + panelBox.width / 2, panelBox.y + panelBox.height / 2);
            for (let i = 0; i < 12; i++) {
              await page.mouse.wheel(0, 120);
              await waitFrames(page, 1);
            }
            await waitScrollSettled(page);
            const endM = await measureShortWindow(page);
            assert.ok(endM.panelST >= endM.panelSH - endM.panelCH - 2, `${label}: wheel must reach end of panel: ${JSON.stringify(endM)}`);
            assert.equal(endM.hasCue, false, `${label}: cue must hide when scrolled to end: ${JSON.stringify(endM)}`);

            // Finished build auto-scroll: top of result box and first line visible, >=100px visible scroller.
            await page.evaluate(() => {
              const c = document.querySelector(".shell-v2-cockpit-center");
              const p = document.querySelector('[data-testid="phone-panel"]');
              if (c) c.scrollTop = 0;
              if (p) p.scrollTop = 0;
            });
            await pane.getByTestId("phone-deploy-branch-input").fill("master");
            await pane.getByTestId("phone-deploy-start-btn").click();
            await page.waitForFunction(
              () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
              null,
              { timeout: 10_000 },
            );
            await waitScrollSettled(page);

            const doneM = await measureShortWindow(page);
            assert.ok(doneM.visScH >= 100, `${label} done: expected visible scroller >= 100px after dock clip, got ${JSON.stringify(doneM)}`);
            assert.equal(doneM.hasCue, true, `${label} done: expected scroll cue`);
            assert.equal(doneM.cueInCenterAndAboveDock, true, `${label} done: cue must be visible inside centre above dock: ${JSON.stringify(doneM)}`);
            assert.equal(doneM.cueOverHead, false, `${label} done: cue overlaps heading: ${JSON.stringify(doneM)}`);
            assert.equal(doneM.resTopVisible, true, `${label} done: top of result box must be visible: ${JSON.stringify(doneM)}`);
            assert.equal(doneM.firstLineVisible, true, `${label} done: first line of result box must be visible: ${JSON.stringify(doneM)}`);

            // idea-3703: cockpit centre scroll-padding-top clears top-row focus ring when phone pane is shown at 900x500.
            if (theme === "dark" && vp.width === 900 && vp.height === 500) {
              const centerPad = await page.evaluate(() => {
                const c = document.querySelector(".shell-v2-cockpit-center");
                return c ? parseFloat(getComputedStyle(c).scrollPaddingTop) : 0;
              });
              assert.ok(centerPad >= 4, `${label}: expected .shell-v2-cockpit-center scroll-padding-top >= 4px while phone pane shown, got ${centerPad}`);
            }

            // Tab and Shift+Tab keep every enabled control in phone-panel clear of the heading, cue, and dock (check dark theme for all 3 sizes).
            if (theme === "dark") {
              const checkActive = async (dir) => {
                const st = await page.evaluate(() => {
                  const active = document.activeElement;
                  const panel = document.querySelector('[data-testid="phone-panel"]');
                  if (!active || !panel || !panel.contains(active)) return { outside: true };
                  const center = document.querySelector(".shell-v2-cockpit-center");
                  const dock = document.querySelector(".shell-v2-right-stack");
                  const cue = document.querySelector('[data-testid="phone-panel-scroll-cue"]');
                  const pr = panel.getBoundingClientRect();
                  const cr = center ? center.getBoundingClientRect() : pr;
                  const dr = dock ? dock.getBoundingClientRect() : null;
                  const ar = active.getBoundingClientRect();
                  const qr = cue ? cue.getBoundingClientRect() : null;
                  const visTop = Math.max(pr.top, cr.top);
                  const visBottom = Math.min(pr.bottom, cr.bottom, dr ? dr.top : innerHeight);
                  const hitCue = Boolean(qr && ar.bottom > qr.top + 0.5 && ar.top < qr.bottom - 0.5 && ar.right > qr.left + 0.5 && ar.left < qr.right - 0.5);
                  return {
                    outside: false,
                    id: active.getAttribute("data-testid") || active.tagName,
                    top: Math.round(ar.top),
                    bottom: Math.round(ar.bottom),
                    visTop: Math.round(visTop),
                    visBottom: Math.round(visBottom),
                    hitCue,
                  };
                });
                if (st.outside) return null;
                assert.equal(st.hitCue, false, `${label} (${dir}): ${st.id} overlaps scroll cue: ${JSON.stringify(st)}`);
                assert.ok(st.top >= st.visTop - 1 && st.bottom <= st.visBottom + 1, `${label} (${dir}): ${st.id} clipped outside visible scroller/dock: ${JSON.stringify(st)}`);
                return st.id;
              };

              const total = await page.evaluate(() =>
                document.querySelectorAll('[data-testid="phone-panel"] button:not(:disabled), [data-testid="phone-panel"] input:not(:disabled)').length,
              );
              await pane.getByTestId("phone-screen-frame").focus();
              const fwd = [];
              for (let i = 0; i < total + 2; i++) {
                await page.keyboard.press("Tab");
                await waitFrames(page, 2);
                const id = await checkActive("Tab");
                if (!id) break;
                fwd.push(id);
              }
              assert.equal(fwd.length, total, `${label} (Tab): visited ${fwd.length}/${total}`);
              const bwd = [];
              for (let i = 0; i < total + 2; i++) {
                await page.keyboard.press("Shift+Tab");
                await waitFrames(page, 2);
                const id = await checkActive("Shift+Tab");
                if (!id) break;
                bwd.push(id);
              }
              assert.equal(bwd.length, total, `${label} (Shift+Tab): visited ${bwd.length}/${total}`);
            }
          }

          // Minor finding 3: when nothing can scroll (panel content fits inside >=100px panel), cue is not shown.
          if (theme === "dark") {
            await page.setViewportSize({ width: 1085, height: 480 });
            await page.waitForFunction(() => window.innerWidth === 1085 && window.innerHeight === 480, null, { timeout: 5_000 });
            await waitFrames(page, 2);
            const noScroll = await page.evaluate(async () => {
              const panel = document.querySelector('[data-testid="phone-panel"]');
              const cards = [...panel.children];
              const saved = cards.map((c) => c.style.display);
              cards.forEach((c) => {
                c.style.display = "none";
              });
              // Wait for ResizeObserver and React to settle after collapsing panel content.
              await new Promise((resolve) => {
                const start = performance.now();
                const tick = () => {
                  const cue = document.querySelector('[data-testid="phone-panel-scroll-cue"]');
                  if ((!cue && panel.scrollHeight <= panel.clientHeight + 1) || performance.now() - start > 1000) {
                    resolve();
                    return;
                  }
                  requestAnimationFrame(tick);
                };
                requestAnimationFrame(() => requestAnimationFrame(tick));
              });
              const out = {
                ch: panel.clientHeight,
                sh: panel.scrollHeight,
                hasCue: Boolean(document.querySelector('[data-testid="phone-panel-scroll-cue"]')),
              };
              cards.forEach((c, i) => {
                c.style.display = saved[i];
              });
              return out;
            });
            assert.ok(noScroll.ch >= 100, `1085x480 empty panel should still be >=100px, got ${JSON.stringify(noScroll)}`);
            assert.equal(noScroll.hasCue, false, `1085x480 non-scrolling panel must not show cue: ${JSON.stringify(noScroll)}`);

            // idea-3699: dynamic scroll-padding-top follows wrapped/enlarged sticky heading height at 390px pane width.
            await page.setViewportSize({ width: 601, height: 844 });
            await page.waitForFunction(() => window.innerWidth === 601 && window.innerHeight === 844, null, { timeout: 5_000 });
            await page.evaluate(() => {
              const el = document.querySelector('[data-testid="phone-pane"]');
              if (el) {
                el.style.width = "390px";
                el.style.maxWidth = "390px";
              }
            });
            await waitFrames(page, 2);
            const dynPad = await page.evaluate(async () => {
              const head = document.querySelector('[data-testid="phone-deploy-card"] > .pp-card-head');
              const body = document.querySelector(".pp-body");
              const span = head?.querySelector("span");
              const origText = span?.textContent ?? "";
              if (span) span.textContent = "Try a branch with an extra long wrapped heading title";
              await new Promise((resolve) => {
                const start = performance.now();
                const tick = () => {
                  const headH = head ? head.getBoundingClientRect().height : 0;
                  const padTop = body ? parseFloat(getComputedStyle(body).scrollPaddingTop) : 0;
                  if ((headH > 40 && padTop >= headH) || performance.now() - start > 1000) {
                    resolve();
                    return;
                  }
                  requestAnimationFrame(tick);
                };
                requestAnimationFrame(() => requestAnimationFrame(tick));
              });
              const headH = head ? head.getBoundingClientRect().height : 0;
              const padTop = body ? parseFloat(getComputedStyle(body).scrollPaddingTop) : 0;
              if (span) span.textContent = origText;
              return { headH: Math.round(headH), padTop: Math.round(padTop) };
            });
            assert.ok(dynPad.headH > 40, `idea-3699: expected wrapped heading > 40px, got ${JSON.stringify(dynPad)}`);
            assert.ok(dynPad.padTop >= dynPad.headH, `idea-3699: scroll-padding-top must cover real heading height: ${JSON.stringify(dynPad)}`);

            // Other station panel (Timeline) keeps min-height: 55dvh (286px at 520px tall).
            await page.evaluate(() => {
              const el = document.querySelector('[data-testid="phone-pane"]');
              if (el) {
                el.style.width = "";
                el.style.maxWidth = "";
              }
            });
            await page.setViewportSize({ width: 1440, height: 900 });
            await page.waitForFunction(() => window.innerWidth === 1440 && window.innerHeight === 900, null, { timeout: 5_000 });
            await page.locator("#station-tab-timeline").click();
            await page.waitForFunction(
              () => document.querySelector('[aria-labelledby="station-tab-timeline"]')?.hidden === false,
              null,
              { timeout: 5_000 },
            );
            await page.setViewportSize({ width: 1085, height: 520 });
            await page.waitForFunction(() => window.innerWidth === 1085 && window.innerHeight === 520, null, { timeout: 5_000 });
            await waitFrames(page, 2);
            const tl = await page.evaluate(() => {
              const panel = [...document.querySelectorAll(".shell-v2-station-panel")].find((el) => !el.hidden);
              const c = document.querySelector(".shell-v2-cockpit-center");
              return {
                minH: panel ? getComputedStyle(panel).minHeight : null,
                h: panel ? Math.round(panel.getBoundingClientRect().height) : 0,
                centerPad: c ? getComputedStyle(c).scrollPaddingTop : null,
              };
            });
            assert.equal(tl.minH, "286px", `Timeline station panel min-height must stay 55dvh (286px at 520px): ${JSON.stringify(tl)}`);
            assert.ok(tl.centerPad === "auto" || tl.centerPad === "0px", `idea-3703: centre scroll-padding-top must not apply when phone pane is hidden: ${JSON.stringify(tl)}`);
          }

          await page.close();
        }
      },
    );
  } finally {
    await srv.close();
  }
});

test("idea-3696: pane shows reserving job with working Cancel, allows immediate restart while gate is closed, and ignores late original start response", { skip, timeout: 120_000 }, async (t) => {
  let listEnteredResolve;
  const listEnteredP = new Promise((r) => { listEnteredResolve = r; });
  let releaseListResolve;
  const releaseListP = new Promise((r) => { releaseListResolve = r; });
  let blockList = false;
  let installCalls = 0;
  let buildCalls = 0;

  const srv = await startDeployPhoneServer({
    fakeStepDelayMs: 20,
    wrapHost: (base) => ({
      ...base,
      async listDevices() {
        if (blockList) {
          blockList = false;
          listEnteredResolve();
          await releaseListP;
        }
        return base.listDevices();
      },
      async install(...args) {
        installCalls++;
        return base.install(...args);
      },
    }),
    builder: async ({ outDir, target }) => {
      buildCalls++;
      const apk = path.join(outDir, `VibeSquad-preview-${target}.apk`);
      fs.writeFileSync(apk, "fake-apk-3696");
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

        // Pre-seed deviceKey via GET /list (normal pane load does this already).
        // Start first deploy while listDevices is gated.
        let postCount = 0;
        let holdFirstPostResolve;
        const holdFirstPostP = new Promise((r) => { holdFirstPostResolve = r; });
        let firstPostObservedResolve;
        const firstPostObservedP = new Promise((r) => { firstPostObservedResolve = r; });
        let firstPostFulfilledResolve;
        const firstPostFulfilledP = new Promise((r) => { firstPostFulfilledResolve = r; });
        let firstPostReq = null;
        let firstPostSettledResolve;
        const firstPostSettledP = new Promise((r) => { firstPostSettledResolve = r; });
        const onPostSettled = (req) => {
          if (firstPostReq && req === firstPostReq) {
            firstPostSettledResolve();
          }
        };
        page.on("requestfinished", onPostSettled);
        page.on("requestfailed", onPostSettled);
        const postRoute = async (route) => {
          if (route.request().method() === "POST") {
            postCount++;
            if (postCount === 1) {
              firstPostReq = route.request();
              // Forward the real request so the server reserves and blocks in listDevices,
              // then hold the HTTP reply so we can deliver a late 409 CANCELLED after job 2 starts.
              const resp = await route.fetch();
              const bodyText = await resp.text();
              firstPostObservedResolve();
              await holdFirstPostP;
              try {
                await route.fulfill({
                  status: resp.status(),
                  contentType: "application/json",
                  body: bodyText,
                }).catch(() => {});
              } finally {
                firstPostFulfilledResolve();
              }
              return;
            }
          }
          await route.continue();
        };
        await page.route("**/__vibesquad/device/*/deploy", postRoute);

        await pane.getByTestId("phone-deploy-branch-input").fill("master");
        blockList = true;
        await pane.getByTestId("phone-deploy-start-btn").click();
        await listEnteredP;

        // Pane discovers the reserving job and shows an enabled Cancel button.
        await pane.getByTestId("phone-deploy-progress").waitFor({ timeout: 5_000 });
        await page.waitForFunction(
          () => {
            const btn = document.querySelector('[data-testid="phone-deploy-cancel-btn"]');
            return Boolean(btn && !btn.disabled);
          },
          null,
          { timeout: 5_000 },
        );
        assert.equal(await pane.getByTestId("phone-deploy-card").getAttribute("data-deploy-state"), "queued");
        const cancelBtn = pane.getByTestId("phone-deploy-cancel-btn");
        assert.equal(await cancelBtn.isDisabled(), false, "Cancel button must be enabled while reserving");

        // Cancel during reserving -> pane shows cancelled and immediately allows a new build.
        await cancelBtn.click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "cancelled",
          null,
          { timeout: 10_000 },
        );
        assert.equal(await pane.getByTestId("phone-deploy-error-title").innerText(), "Build cancelled");
        assert.equal(await pane.getByTestId("phone-deploy-start-btn").isDisabled(), false, "Build & open must be enabled right after reserving cancel");

        // Start a second build while the first listDevices gate is still closed.
        await pane.getByTestId("phone-deploy-branch-input").fill("master");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
          null,
          { timeout: 10_000 },
        );

        // Release first listDevices gate and wait until its late HTTP response is delivered/settled and rendered.
        releaseListResolve();
        await firstPostObservedP;
        holdFirstPostResolve();
        await firstPostFulfilledP;
        await firstPostSettledP;
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

        // Newer finished job must remain shown with no second error.
        assert.equal(await pane.getByTestId("phone-deploy-card").getAttribute("data-deploy-state"), "done");
        assert.equal(await pane.getByTestId("phone-deploy-error").count(), 0);
        assert.equal(buildCalls, 1, `expected only 1 build, saw ${buildCalls}`);
        assert.equal(installCalls, 1, `expected only 1 install, saw ${installCalls}`);
        page.off("requestfinished", onPostSettled);
        page.off("requestfailed", onPostSettled);
        await page.unroute("**/__vibesquad/device/*/deploy", postRoute);
        await page.close();
      },
    );
  } finally {
    releaseListResolve();
    await srv.close();
  }
});

test("idea-3703 starting: clears previous result at once, shows reserving progress without height jump, disables/hides Cancel until job known, announces once, and keeps refused errors", { skip, timeout: 120_000 }, async (t) => {
  let listEnteredResolve;
  let listEnteredP = new Promise((r) => { listEnteredResolve = r; });
  let releaseListResolve;
  let releaseListP = new Promise((r) => { releaseListResolve = r; });
  let blockList = false;

  const srv = await startDeployPhoneServer({
    fakeStepDelayMs: 20,
    wrapHost: (base) => ({
      ...base,
      async listDevices() {
        if (blockList) {
          blockList = false;
          listEnteredResolve();
          await releaseListP;
        }
        return base.listDevices();
      },
    }),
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

        // First produce a failed result box so we verify it clears immediately on the next start.
        await pane.getByTestId("phone-deploy-branch-input").fill("fake/fail-building");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "failed",
          null,
          { timeout: 10_000 },
        );
        const beforeBox = await pane.getByTestId("phone-deploy-card").boundingBox();
        assert.ok(beforeBox, "card box before start must exist");

        // Observe live-region text changes.
        await page.evaluate(() => {
          const live = document.querySelector('[data-testid="phone-deploy-live"]');
          window.__liveChanges3703 = [];
          if (!live) return;
          const record = () => {
            const text = (live.textContent || "").trim();
            if (window.__liveChanges3703.at(-1) !== text) {
              window.__liveChanges3703.push(text);
            }
          };
          const obs = new MutationObserver(record);
          obs.observe(live, { childList: true, characterData: true, subtree: true });
          window.__liveObs3703 = obs;
        });

        // Hold GET /deploy probe so we can inspect the exact moment right after clicking Build & open before job is known.
        let holdProbe = true;
        let releaseProbeResolve;
        const releaseProbeP = new Promise((r) => { releaseProbeResolve = r; });
        const probeRoute = async (route) => {
          if (route.request().method() === "GET" && holdProbe) {
            await releaseProbeP;
          }
          await route.continue().catch(() => {});
        };
        await page.route("**/__vibesquad/device/*/deploy", probeRoute);

        listEnteredP = new Promise((r) => { listEnteredResolve = r; });
        releaseListP = new Promise((r) => { releaseListResolve = r; });
        blockList = true;

        await pane.getByTestId("phone-deploy-branch-input").fill("master");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

        // Immediate frame assertions before GET /deploy reveals the reserving job.
        const immediate = await page.evaluate(() => {
          const card = document.querySelector('[data-testid="phone-deploy-card"]');
          const err = document.querySelector('[data-testid="phone-deploy-error"]');
          const prog = document.querySelector('[data-testid="phone-deploy-progress"]');
          const status = document.querySelector('[data-testid="phone-deploy-status"]');
          const cancel = document.querySelector('[data-testid="phone-deploy-cancel-btn"]');
          const live = document.querySelector('[data-testid="phone-deploy-live"]');
          return {
            height: card ? Math.round(card.getBoundingClientRect().height) : 0,
            hasError: Boolean(err),
            hasProgress: Boolean(prog),
            statusText: status?.textContent?.trim() ?? "",
            cancelPresent: Boolean(cancel),
            cancelDisabled: cancel ? cancel.disabled : true,
            liveText: live?.textContent?.trim() ?? "",
            changes: [...(window.__liveChanges3703 || [])],
          };
        });

        assert.equal(immediate.hasError, false, "previous failed box must disappear immediately on Build & open");
        assert.equal(immediate.hasProgress, true, "reserving progress box must appear immediately on Build & open");
        assert.equal(immediate.statusText, "Getting the phone ready…", `unexpected immediate status: ${immediate.statusText}`);
        assert.equal(immediate.cancelDisabled, true, "Cancel must be absent or disabled until job is known");
        assert.ok(immediate.liveText.includes("Getting the phone ready…"), `unexpected live announcement: ${immediate.liveText}`);

        // Wait until the server actually entered listDevices, then release GET /deploy so the reserving job arrives.
        await listEnteredP;
        holdProbe = false;
        releaseProbeResolve();

        await page.waitForFunction(
          () => {
            const btn = document.querySelector('[data-testid="phone-deploy-cancel-btn"]');
            return Boolean(btn && !btn.disabled);
          },
          null,
          { timeout: 5_000 },
        );
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

        const afterJob = await page.evaluate(() => {
          const card = document.querySelector('[data-testid="phone-deploy-card"]');
          const status = document.querySelector('[data-testid="phone-deploy-status"]');
          const live = document.querySelector('[data-testid="phone-deploy-live"]');
          window.__liveObs3703?.disconnect();
          return {
            height: card ? Math.round(card.getBoundingClientRect().height) : 0,
            statusText: status?.textContent?.trim() ?? "",
            liveText: live?.textContent?.trim() ?? "",
            changes: [...(window.__liveChanges3703 || [])],
          };
        });

        assert.equal(afterJob.statusText, "Getting the phone ready…", `unexpected reserving status: ${afterJob.statusText}`);
        assert.ok(
          Math.abs(afterJob.height - immediate.height) <= 2,
          `card height must not jump when reserving job arrives: before=${Math.round(beforeBox.height)}, during=${immediate.height}, after=${afterJob.height}`,
        );
        assert.equal(
          afterJob.changes.length,
          immediate.changes.length,
          `expected screen-reader announcement once across starting -> queued, got ${JSON.stringify(afterJob.changes)}`,
        );

        await page.unroute("**/__vibesquad/device/*/deploy", probeRoute);

        // Cancel the reserving job so we can test a refused start right after.
        await pane.getByTestId("phone-deploy-cancel-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "cancelled",
          null,
          { timeout: 10_000 },
        );
        releaseListResolve();

        // Refused start still surfaces the server error clearly.
        const refuseRoute = async (route) => {
          if (route.request().method() === "POST") {
            await route.fulfill({
              status: 400,
              contentType: "application/json",
              body: JSON.stringify({ code: "BAD_REF", error: "unknown branch nope" }),
            });
            return;
          }
          await route.continue().catch(() => {});
        };
        await page.route("**/__vibesquad/device/*/deploy", refuseRoute);
        await pane.getByTestId("phone-deploy-branch-input").fill("no-such-branch");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-error-title"]')?.textContent === "Branch not found",
          null,
          { timeout: 5_000 },
        );
        await page.unroute("**/__vibesquad/device/*/deploy", refuseRoute);
        await page.close();
      },
    );
  } finally {
    releaseListResolve();
    await srv.close();
  }
});

test("idea-3703 cancel focus: keyboard reserving cancel and mouse running cancel keep focus in card and in view; slow cancel does not steal focus", { skip, timeout: 120_000 }, async (t) => {
  let listEnteredResolve;
  let listEnteredP = new Promise((r) => { listEnteredResolve = r; });
  let releaseListResolve;
  let releaseListP = new Promise((r) => { releaseListResolve = r; });
  let blockList = false;

  let buildEnteredResolve;
  let buildEnteredP = new Promise((r) => { buildEnteredResolve = r; });
  let releaseBuildResolve;
  let releaseBuildP = new Promise((r) => { releaseBuildResolve = r; });
  let blockBuild = false;

  const srv = await startDeployPhoneServer({
    fakeStepDelayMs: 20,
    wrapHost: (base) => ({
      ...base,
      async listDevices() {
        if (blockList) {
          blockList = false;
          listEnteredResolve();
          await releaseListP;
        }
        return base.listDevices();
      },
    }),
    builder: async ({ outDir, target, signal }) => {
      if (blockBuild) {
        blockBuild = false;
        buildEnteredResolve();
        await Promise.race([
          releaseBuildP,
          new Promise((_, rej) => {
            if (signal?.aborted) rej(new Error("aborted"));
            else signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
          }),
        ]);
      }
      const apk = path.join(outDir, `VibeSquad-preview-${target}.apk`);
      fs.writeFileSync(apk, "fake-apk-3703");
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

        const readFocus = () =>
          page.evaluate(() => {
            const active = document.activeElement;
            const card = document.querySelector('[data-testid="phone-deploy-card"]');
            const panel = document.querySelector('[data-testid="phone-panel"]');
            const ar = active?.getBoundingClientRect();
            const pr = panel?.getBoundingClientRect();
            return {
              isBody: !active || active === document.body || active === document.documentElement,
              inCard: Boolean(active && card && card.contains(active)),
              testId: active?.getAttribute?.("data-testid") ?? null,
              tag: active?.tagName ?? null,
              inView: Boolean(ar && pr && ar.top >= pr.top - 1 && ar.bottom <= pr.bottom + 1),
            };
          });

        // A. Cancel while reserving via keyboard Enter.
        listEnteredP = new Promise((r) => { listEnteredResolve = r; });
        releaseListP = new Promise((r) => { releaseListResolve = r; });
        blockList = true;
        await pane.getByTestId("phone-deploy-branch-input").fill("master");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await listEnteredP;
        await page.waitForFunction(() => {
          const b = document.querySelector('[data-testid="phone-deploy-cancel-btn"]');
          return Boolean(b && !b.disabled);
        }, null, { timeout: 5_000 });
        await pane.getByTestId("phone-deploy-cancel-btn").focus();
        await page.keyboard.press("Enter");
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "cancelled",
          null,
          { timeout: 10_000 },
        );
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const focusA = await readFocus();
        assert.equal(focusA.isBody, false, `reserving keyboard cancel dropped focus to body: ${JSON.stringify(focusA)}`);
        assert.equal(focusA.inCard, true, `reserving keyboard cancel focus must stay in card: ${JSON.stringify(focusA)}`);
        assert.ok(
          focusA.testId === "phone-deploy-branch-input" || focusA.testId === "phone-deploy-error-title",
          `expected branch input or result heading focused, got ${JSON.stringify(focusA)}`,
        );
        assert.equal(focusA.inView, true, `focused element must stay visible in panel: ${JSON.stringify(focusA)}`);
        releaseListResolve();

        // B. Cancel running build via mouse click.
        buildEnteredP = new Promise((r) => { buildEnteredResolve = r; });
        releaseBuildP = new Promise((r) => { releaseBuildResolve = r; });
        blockBuild = true;
        await pane.getByTestId("phone-deploy-branch-input").fill("master");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await buildEnteredP;
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "building",
          null,
          { timeout: 5_000 },
        );
        await pane.getByTestId("phone-deploy-cancel-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "cancelled",
          null,
          { timeout: 10_000 },
        );
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const focusB = await readFocus();
        assert.equal(focusB.isBody, false, `running mouse cancel dropped focus to body: ${JSON.stringify(focusB)}`);
        assert.equal(focusB.inCard, true, `running mouse cancel focus must stay in card: ${JSON.stringify(focusB)}`);
        assert.ok(
          focusB.testId === "phone-deploy-branch-input" || focusB.testId === "phone-deploy-error-title",
          `expected branch input or result heading focused, got ${JSON.stringify(focusB)}`,
        );
        releaseBuildResolve();

        // C. Slow cancel where user moves focus elsewhere before reply arrives -> do not steal focus.
        buildEnteredP = new Promise((r) => { buildEnteredResolve = r; });
        releaseBuildP = new Promise((r) => { releaseBuildResolve = r; });
        blockBuild = true;
        let cancelInFlightResolve;
        const cancelInFlightP = new Promise((r) => { cancelInFlightResolve = r; });
        let releaseCancelResolve;
        const releaseCancelP = new Promise((r) => { releaseCancelResolve = r; });
        const holdCancelRoute = async (route) => {
          if (route.request().method() === "POST") {
            const resp = await route.fetch();
            const body = await resp.text();
            cancelInFlightResolve();
            await releaseCancelP;
            await route.fulfill({ status: resp.status(), contentType: "application/json", body }).catch(() => {});
            return;
          }
          await route.continue().catch(() => {});
        };
        await page.route("**/__vibesquad/device/*/deploy/cancel", holdCancelRoute);
        await pane.getByTestId("phone-deploy-branch-input").fill("master");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await buildEnteredP;
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "building",
          null,
          { timeout: 5_000 },
        );
        await pane.getByTestId("phone-deploy-cancel-btn").click();
        await cancelInFlightP;
        await pane.getByTestId("phone-screen-frame").focus();
        releaseCancelResolve();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "cancelled",
          null,
          { timeout: 10_000 },
        );
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const focusC = await readFocus();
        assert.equal(focusC.testId, "phone-screen-frame", `slow cancel must not steal focus back from user: ${JSON.stringify(focusC)}`);
        await page.unroute("**/__vibesquad/device/*/deploy/cancel", holdCancelRoute);
        releaseBuildResolve();
        await page.close();
      },
    );
  } finally {
    releaseListResolve();
    releaseBuildResolve();
    await srv.close();
  }
});

test("idea-3703 centre scroll: user scrolling .shell-v2-cockpit-center outside pane prevents finish auto-scroll; code's own centre scroll does not", { skip, timeout: 120_000 }, async (t) => {
  let buildEnteredResolve;
  let buildEnteredP = new Promise((r) => { buildEnteredResolve = r; });
  let releaseBuildResolve;
  let releaseBuildP = new Promise((r) => { releaseBuildResolve = r; });
  let blockBuild = false;

  const shaA = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const shaB = execFileSync("git", ["rev-parse", "HEAD~1"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const srv = await startDeployPhoneServer({
    fakeStepDelayMs: 20,
    builder: async ({ outDir, target }) => {
      if (blockBuild) {
        blockBuild = false;
        buildEnteredResolve();
        await releaseBuildP;
      }
      const apk = path.join(outDir, `VibeSquad-preview-${target}.apk`);
      fs.writeFileSync(apk, "fake-apk-3703-scroll");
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
        await page.setViewportSize({ width: 900, height: 500 });
        await page.waitForFunction(() => window.innerWidth === 900 && window.innerHeight === 500, null, { timeout: 5_000 });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

        const waitScrollSettled = () =>
          page.evaluate(
            () =>
              new Promise((resolve) => {
                const pos = () => {
                  const p = document.querySelector('[data-testid="phone-panel"]');
                  const c = document.querySelector(".shell-v2-cockpit-center");
                  return `${p ? Math.round(p.scrollTop) : 0}:${c ? Math.round(c.scrollTop) : 0}`;
                };
                let last = pos();
                let sawChange = false;
                let stable = 0;
                let frames = 0;
                const start = performance.now();
                const tick = () => {
                  frames++;
                  const cur = pos();
                  if (cur !== last) {
                    sawChange = true;
                    last = cur;
                    stable = 0;
                  } else if (frames >= 3) {
                    stable++;
                  }
                  if ((sawChange && stable >= 5) || (!sawChange && stable >= 12) || performance.now() - start > 2000) {
                    resolve();
                    return;
                  }
                  requestAnimationFrame(tick);
                };
                requestAnimationFrame(tick);
              }),
          );

        const canCenterScroll = await page.evaluate(() => {
          const c = document.querySelector(".shell-v2-cockpit-center");
          return Boolean(c && c.scrollHeight > c.clientHeight + 1);
        });
        assert.equal(canCenterScroll, true, "expected .shell-v2-cockpit-center to be scrollable at 900x500");

        // A. Code's own centre scroll must NOT suppress finish auto-scroll.
        buildEnteredP = new Promise((r) => { buildEnteredResolve = r; });
        releaseBuildP = new Promise((r) => { releaseBuildResolve = r; });
        blockBuild = true;
        await page.evaluate(() => {
          const c = document.querySelector(".shell-v2-cockpit-center");
          const p = document.querySelector('[data-testid="phone-panel"]');
          if (c) c.scrollTop = 0;
          if (p) p.scrollTop = 0;
        });
        await pane.getByTestId("phone-deploy-branch-input").fill(shaA);
        await pane.getByTestId("phone-deploy-start-btn").click();
        await Promise.race([
          buildEnteredP,
          page.waitForFunction(
            () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "failed",
            null,
            { timeout: 10_000 },
          ).then(async () => {
            throw new Error(`Case A failed before builder: ${await pane.getByTestId("phone-deploy-error-title").innerText()} / ${await pane.getByTestId("phone-deploy-error-next").innerText()}`);
          }),
        ]);
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "building",
          null,
          { timeout: 5_000 },
        );
        await waitScrollSettled();
        releaseBuildResolve();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
          null,
          { timeout: 10_000 },
        );
        await waitScrollSettled();
        const autoFinish = await page.evaluate(() => {
          const c = document.querySelector(".shell-v2-cockpit-center");
          const p = document.querySelector('[data-testid="phone-panel"]');
          const d = document.querySelector(".shell-v2-right-stack");
          const done = document.querySelector('[data-testid="phone-deploy-done"]');
          const cr = c.getBoundingClientRect();
          const pr = p.getBoundingClientRect();
          const dr = d?.getBoundingClientRect();
          const rr = done.getBoundingClientRect();
          const visTop = Math.max(pr.top, cr.top);
          const visBottom = Math.min(pr.bottom, cr.bottom, dr ? dr.top : innerHeight);
          return {
            centerST: Math.round(c.scrollTop),
            panelST: Math.round(p.scrollTop),
            doneTop: Math.round(rr.top),
            visTop: Math.round(visTop),
            visBottom: Math.round(visBottom),
            topVisible: rr.top >= visTop - 1 && rr.top <= visBottom - 12,
          };
        });
        assert.equal(autoFinish.topVisible, true, `finish auto-scroll must still show done result when user did not scroll: ${JSON.stringify(autoFinish)}`);

        // B. User scrolling .shell-v2-cockpit-center outside the pane MUST suppress finish auto-scroll.
        buildEnteredP = new Promise((r) => { buildEnteredResolve = r; });
        releaseBuildP = new Promise((r) => { releaseBuildResolve = r; });
        blockBuild = true;
        await page.evaluate(() => {
          const c = document.querySelector(".shell-v2-cockpit-center");
          const p = document.querySelector('[data-testid="phone-panel"]');
          if (c) c.scrollTop = 0;
          if (p) p.scrollTop = 0;
        });
        await pane.getByTestId("phone-deploy-branch-input").fill(shaB);
        await pane.getByTestId("phone-deploy-start-btn").click();
        await Promise.race([
          buildEnteredP,
          page.waitForFunction(
            () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "failed",
            null,
            { timeout: 10_000 },
          ).then(async () => {
            throw new Error(`Case B failed before builder: ${await pane.getByTestId("phone-deploy-error-title").innerText()} / ${await pane.getByTestId("phone-deploy-error-next").innerText()}`);
          }),
        ]);
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "building",
          null,
          { timeout: 5_000 },
        );
        await waitScrollSettled();
        const userScrollTop = await page.evaluate(() => {
          const c = document.querySelector(".shell-v2-cockpit-center");
          if (!c) return 0;
          // Dispatch user wheel directly on .shell-v2-cockpit-center (outside .pp-root) and move centre to top.
          c.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
          c.scrollTop = 0;
          return Math.round(c.scrollTop);
        });
        releaseBuildResolve();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
          null,
          { timeout: 10_000 },
        );
        await waitScrollSettled();
        const afterUserScroll = await page.evaluate(() => {
          const c = document.querySelector(".shell-v2-cockpit-center");
          return { centerST: c ? Math.round(c.scrollTop) : -1 };
        });
        assert.equal(
          afterUserScroll.centerST,
          userScrollTop,
          `finish must not move .shell-v2-cockpit-center after user scrolled it outside the pane: before=${userScrollTop}, after=${afterUserScroll.centerST}`,
        );
        await page.close();
      },
    );
  } finally {
    releaseBuildResolve();
    await srv.close();
  }
});

test("idea-3706 (1): disabled Cancel right after Build & open explains why for mouse and screen reader without changing card height", { skip, timeout: 120_000 }, async (t) => {
  let listEnteredResolve;
  const listEnteredP = new Promise((r) => { listEnteredResolve = r; });
  let releaseListResolve;
  const releaseListP = new Promise((r) => { releaseListResolve = r; });
  let blockList = false;

  const srv = await startDeployPhoneServer({
    fakeStepDelayMs: 20,
    wrapHost: (base) => ({
      ...base,
      async listDevices() {
        if (blockList) {
          blockList = false;
          listEnteredResolve();
          await releaseListP;
        }
        return base.listDevices();
      },
    }),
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

        let holdProbe = true;
        let releaseProbeResolve;
        const releaseProbeP = new Promise((r) => { releaseProbeResolve = r; });
        const probeRoute = async (route) => {
          if (route.request().method() === "GET" && holdProbe) {
            await releaseProbeP;
          }
          await route.continue().catch(() => {});
        };
        await page.route("**/__vibesquad/device/*/deploy", probeRoute);

        blockList = true;
        await pane.getByTestId("phone-deploy-branch-input").fill("master");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await pane.getByTestId("phone-deploy-progress").waitFor();

        const startingInfo = await page.evaluate(() => {
          const parseRgb = (s) => {
            const m = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/);
            if (!m) return null;
            return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
          };
          const relLum = ({ r, g, b }) => {
            const ch = (v) => {
              const x = v / 255;
              return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
            };
            return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
          };
          const contrast = (fg, bg) => {
            const l1 = Math.max(relLum(fg), relLum(bg));
            const l2 = Math.min(relLum(fg), relLum(bg));
            return (l1 + 0.05) / (l2 + 0.05);
          };
          const effectiveBg = (el) => {
            let cur = el;
            while (cur) {
              const c = parseRgb(getComputedStyle(cur).backgroundColor);
              if (c && c.a > 0.9) return c;
              cur = cur.parentElement;
            }
            return { r: 0, g: 0, b: 0, a: 1 };
          };

          const card = document.querySelector('[data-testid="phone-deploy-card"]');
          const btn = document.querySelector('[data-testid="phone-deploy-cancel-btn"]');
          const descId = btn?.getAttribute("aria-describedby") || "";
          const descEl = descId ? document.getElementById(descId) : null;
          const descStyle = descEl ? getComputedStyle(descEl) : null;
          const descRect = descEl ? descEl.getBoundingClientRect() : null;
          const btnStyle = btn ? getComputedStyle(btn) : null;
          const srDupes = Array.from(card?.querySelectorAll(".pp-sr-only") || []).filter(
            (el) => descEl && el !== descEl && (el.textContent || "").trim() === (descEl.textContent || "").trim(),
          ).length;
          const fg = btnStyle ? parseRgb(btnStyle.color) : null;
          const bg = btn ? effectiveBg(btn) : null;
          return {
            disabled: Boolean(btn?.disabled),
            title: btn?.getAttribute("title"),
            btnBg: btnStyle?.backgroundColor || "",
            btnBorderStyle: btnStyle?.borderTopStyle || "",
            btnContrast: fg && bg ? contrast(fg, bg) : 0,
            descId,
            descText: descEl?.textContent?.trim() || "",
            descPosition: descStyle?.position || "",
            descVisibility: descStyle?.visibility || "",
            descWidth: descRect ? descRect.width : 0,
            descHeight: descRect ? descRect.height : 0,
            descRole: descEl?.getAttribute("role") || null,
            descAriaLive: descEl?.getAttribute("aria-live") || null,
            srDupes,
            cardHeight: card ? Math.round(card.getBoundingClientRect().height) : 0,
            rowHeight: btn?.closest(".pp-deploy-row") ? Math.round(btn.closest(".pp-deploy-row").getBoundingClientRect().height) : 0,
          };
        });

        assert.equal(startingInfo.disabled, true, "Cancel must be disabled before job arrives");
        assert.equal(startingInfo.title, null, `disabled Cancel should not duplicate visible reason in title: ${JSON.stringify(startingInfo)}`);
        assert.ok(startingInfo.descId.length > 0 && startingInfo.descText.length > 0, `disabled Cancel must have aria-describedby text: ${JSON.stringify(startingInfo)}`);
        assert.equal(startingInfo.descText, "You can cancel in a moment.", `unexpected starting cancel reason: ${startingInfo.descText}`);
        assert.notEqual(startingInfo.descPosition, "absolute", `reason element must be visible in layout flow: ${JSON.stringify(startingInfo)}`);
        assert.equal(startingInfo.descVisibility, "visible", `reason element must be visible: ${JSON.stringify(startingInfo)}`);
        assert.ok(startingInfo.descWidth > 40 && startingInfo.descHeight >= 12, `reason element must have visible box: ${JSON.stringify(startingInfo)}`);
        assert.equal(startingInfo.srDupes, 0, `must not duplicate cancel reason in hidden sr-only text: ${JSON.stringify(startingInfo)}`);
        assert.equal(startingInfo.descRole, null, `reason element must not be a live status region: ${JSON.stringify(startingInfo)}`);
        assert.equal(startingInfo.descAriaLive, null, `reason element must not have aria-live: ${JSON.stringify(startingInfo)}`);
        assert.doesNotMatch(startingInfo.descText, /once the phone is ready|starts this build/i, "reason must not clash with Getting the phone ready");
        assert.equal(startingInfo.btnBg, "rgba(0, 0, 0, 0)", `disabled Cancel should have transparent fill, not solid grey: ${JSON.stringify(startingInfo)}`);
        assert.equal(startingInfo.btnBorderStyle, "dashed", `disabled Cancel should have dashed border: ${JSON.stringify(startingInfo)}`);
        assert.ok(startingInfo.btnContrast >= 4.5, `disabled Cancel label contrast must stay readable (>=4.5): ${startingInfo.btnContrast.toFixed(2)}`);

        await listEnteredP;
        holdProbe = false;
        releaseProbeResolve();

        await page.waitForFunction(() => {
          const btn = document.querySelector('[data-testid="phone-deploy-cancel-btn"]');
          return Boolean(btn && !btn.disabled);
        }, null, { timeout: 5_000 });

        const enabledInfo = await page.evaluate(() => {
          const card = document.querySelector('[data-testid="phone-deploy-card"]');
          const btn = document.querySelector('[data-testid="phone-deploy-cancel-btn"]');
          const reason = document.querySelector('[data-testid="phone-deploy-cancel-reason"]');
          return {
            disabled: Boolean(btn?.disabled),
            title: btn?.getAttribute("title"),
            descId: btn?.getAttribute("aria-describedby"),
            reasonPresent: Boolean(reason),
            cardHeight: card ? Math.round(card.getBoundingClientRect().height) : 0,
          };
        });
        assert.equal(enabledInfo.disabled, false);
        assert.equal(enabledInfo.title, null, "enabled Cancel must not have disabled title");
        assert.equal(enabledInfo.descId, null, "enabled Cancel must clear disabled aria-describedby");
        assert.equal(enabledInfo.reasonPresent, false, "reason line must unmount once Cancel is enabled");
        assert.ok(Math.abs(enabledInfo.cardHeight - startingInfo.cardHeight) <= 1, `card height must not change: ${startingInfo.cardHeight} -> ${enabledInfo.cardHeight}`);

        await page.unroute("**/__vibesquad/device/*/deploy", probeRoute);
        releaseListResolve();
        await page.close();
      },
    );
  } finally {
    releaseListResolve();
    await srv.close();
  }
});

test("idea-3706 (2): after Cancel, live region stays quiet when focus moves to result heading and announces when focus does not move there", { skip, timeout: 120_000 }, async (t) => {
  let buildEnteredResolve;
  let buildEnteredP = new Promise((r) => { buildEnteredResolve = r; });
  let releaseBuildResolve;
  let releaseBuildP = new Promise((r) => { releaseBuildResolve = r; });
  let blockBuild = false;

  const srv = await startDeployPhoneServer({
    fakeStepDelayMs: 20,
    builder: async ({ outDir, target, signal }) => {
      if (blockBuild) {
        blockBuild = false;
        buildEnteredResolve();
        await Promise.race([
          releaseBuildP,
          new Promise((_, rej) => {
            if (signal?.aborted) rej(new Error("aborted"));
            else signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
          }),
        ]);
      }
      const apk = path.join(outDir, `VibeSquad-preview-${target}.apk`);
      fs.writeFileSync(apk, "fake-apk-3706-2");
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

        const startLiveCapture = () =>
          page.evaluate(() => {
            window.__liveObs3706?.disconnect();
            window.__liveLog3706 = [];
            const live = document.querySelector('[data-testid="phone-deploy-live"]');
            if (!live) return;
            const obs = new MutationObserver(() => {
              const txt = (live.textContent || "").trim();
              if (txt && window.__liveLog3706.at(-1) !== txt) {
                window.__liveLog3706.push(txt);
              }
            });
            obs.observe(live, { childList: true, characterData: true, subtree: true });
            window.__liveObs3706 = obs;
          });

        const readLiveCapture = () =>
          page.evaluate(() => {
            window.__liveObs3706?.disconnect();
            const live = document.querySelector('[data-testid="phone-deploy-live"]');
            const active = document.activeElement;
            const descId = active?.getAttribute?.("aria-describedby") || "";
            const descEl = descId ? document.getElementById(descId) : null;
            return {
              currentText: (live?.textContent || "").trim(),
              log: [...(window.__liveLog3706 || [])],
              activeTestId: active?.getAttribute?.("data-testid") ?? null,
              activeDescId: descId,
              activeDescText: descEl?.textContent?.trim() ?? "",
            };
          });

        // A. Normal cancel: focus moves to error title -> live region must stay quiet for that cancelled result.
        buildEnteredP = new Promise((r) => { buildEnteredResolve = r; });
        releaseBuildP = new Promise((r) => { releaseBuildResolve = r; });
        blockBuild = true;
        await pane.getByTestId("phone-deploy-branch-input").fill("master");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await buildEnteredP;
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "building",
          null,
          { timeout: 5_000 },
        );
        await startLiveCapture();
        await pane.getByTestId("phone-deploy-cancel-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "cancelled",
          null,
          { timeout: 10_000 },
        );
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const capA = await readLiveCapture();
        assert.equal(capA.activeTestId, "phone-deploy-error-title", `expected focus on result heading: ${JSON.stringify(capA)}`);
        assert.ok(capA.activeDescId.length > 0, `focused result heading must link next-step via aria-describedby: ${JSON.stringify(capA)}`);
        assert.equal(capA.activeDescText, "Start another build whenever you're ready.", `unexpected describedby next step: ${JSON.stringify(capA)}`);
        assert.equal(
          capA.log.some((t) => /cancelled/i.test(t)),
          false,
          `live region must stay quiet when focus moves to heading: ${JSON.stringify(capA)}`,
        );
        assert.equal(capA.currentText, "", `live region should be empty for quieted cancelled result: ${JSON.stringify(capA)}`);
        releaseBuildResolve();

        // B. Slow cancel where user moves focus to phone screen -> live region MUST still announce cancelled result.
        buildEnteredP = new Promise((r) => { buildEnteredResolve = r; });
        releaseBuildP = new Promise((r) => { releaseBuildResolve = r; });
        blockBuild = true;
        let cancelInFlightResolve;
        const cancelInFlightP = new Promise((r) => { cancelInFlightResolve = r; });
        let releaseCancelResolve;
        const releaseCancelP = new Promise((r) => { releaseCancelResolve = r; });
        const holdCancelRoute = async (route) => {
          if (route.request().method() === "POST") {
            const resp = await route.fetch();
            const body = await resp.text();
            cancelInFlightResolve();
            await releaseCancelP;
            await route.fulfill({ status: resp.status(), contentType: "application/json", body }).catch(() => {});
            return;
          }
          await route.continue().catch(() => {});
        };
        await page.route("**/__vibesquad/device/*/deploy/cancel", holdCancelRoute);
        await pane.getByTestId("phone-deploy-branch-input").fill("master");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await buildEnteredP;
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "building",
          null,
          { timeout: 5_000 },
        );
        await startLiveCapture();
        await pane.getByTestId("phone-deploy-cancel-btn").click();
        await cancelInFlightP;
        await pane.getByTestId("phone-screen-frame").focus();
        releaseCancelResolve();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "cancelled",
          null,
          { timeout: 10_000 },
        );
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const capB = await readLiveCapture();
        assert.equal(capB.activeTestId, "phone-screen-frame");
        assert.equal(
          capB.log.some((t) => /cancelled/i.test(t)),
          true,
          `live region must announce when focus did not move to heading: ${JSON.stringify(capB)}`,
        );
        await page.unroute("**/__vibesquad/device/*/deploy/cancel", holdCancelRoute);
        releaseBuildResolve();

        // C. Cancel returns NO_ACTIVE_DEPLOY with phase=done (focus goes to branch input, not heading) -> live region MUST announce.
        buildEnteredP = new Promise((r) => { buildEnteredResolve = r; });
        releaseBuildP = new Promise((r) => { releaseBuildResolve = r; });
        blockBuild = true;
        const doneRaceRoute = async (route) => {
          if (route.request().method() === "POST") {
            const reqBody = route.request().postDataJSON();
            // Cancel the real server job so it does not complete and cache a saved APK for Case D.
            await route.fetch().catch(() => {});
            await route.fulfill({
              status: 409,
              contentType: "application/json",
              body: JSON.stringify({
                code: "NO_ACTIVE_DEPLOY",
                error: "already finished",
                job: {
                  jobId: reqBody.jobId,
                  deviceId: "dev_fakeemulator01",
                  ref: "master",
                  sha: "1234567890abcdef1234567890abcdef12345678",
                  phase: "done",
                  reusedApk: false,
                  startedAt: new Date(Date.now() - 2000).toISOString(),
                  updatedAt: new Date().toISOString(),
                  finishedAt: new Date().toISOString(),
                  code: null,
                  error: null,
                },
              }),
            });
            return;
          }
          await route.continue().catch(() => {});
        };
        await page.route("**/__vibesquad/device/*/deploy/cancel", doneRaceRoute);
        await pane.getByTestId("phone-deploy-branch-input").fill("master");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await buildEnteredP;
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "building",
          null,
          { timeout: 5_000 },
        );
        await startLiveCapture();
        await pane.getByTestId("phone-deploy-cancel-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
          null,
          { timeout: 10_000 },
        );
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const capC = await readLiveCapture();
        assert.equal(capC.activeTestId, "phone-deploy-branch-input", `expected focus on branch input for done result: ${JSON.stringify(capC)}`);
        assert.equal(
          capC.log.some((t) => /opened master/i.test(t)),
          true,
          `live region must announce done when focus fell back to branch input: ${JSON.stringify(capC)}`,
        );
        await page.unroute("**/__vibesquad/device/*/deploy/cancel", doneRaceRoute);
        releaseBuildResolve();
        // Wait for Case C's server-side job (which doneRaceRoute forwarded to cancel via route.fetch()) to finish.
        await page.evaluate(async () => {
          for (let i = 0; i < 100; i++) {
            const res = await fetch("/__vibesquad/device/dev_fakeemulator01/deploy", { credentials: "same-origin", cache: "no-store" });
            const body = await res.json();
            if (!body.busy) return;
            await new Promise((r) => setTimeout(r, 30));
          }
          throw new Error("Case C server job did not finish before Case D");
        });

        // D. Cancel returns NO_ACTIVE_DEPLOY with RESULT_UNKNOWN -> focus moves to heading linked to next step; live region stays quiet.
        buildEnteredP = new Promise((r) => { buildEnteredResolve = r; });
        releaseBuildP = new Promise((r) => { releaseBuildResolve = r; });
        blockBuild = true;
        const unknownRaceRoute = async (route) => {
          if (route.request().method() === "POST") {
            const reqBody = route.request().postDataJSON();
            await route.fetch().catch(() => {});
            await route.fulfill({
              status: 409,
              contentType: "application/json",
              body: JSON.stringify({
                code: "NO_ACTIVE_DEPLOY",
                error: "already finished",
                job: {
                  jobId: reqBody.jobId,
                  deviceId: "dev_fakeemulator01",
                  ref: "master",
                  sha: "1234567890abcdef1234567890abcdef12345678",
                  phase: "failed",
                  reusedApk: false,
                  startedAt: new Date(Date.now() - 2000).toISOString(),
                  updatedAt: new Date().toISOString(),
                  finishedAt: new Date().toISOString(),
                  code: "RESULT_UNKNOWN",
                  error: "could not save final job record",
                },
              }),
            });
            return;
          }
          await route.continue().catch(() => {});
        };
        await page.route("**/__vibesquad/device/*/deploy/cancel", unknownRaceRoute);
        await pane.getByTestId("phone-deploy-branch-input").fill("master");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await buildEnteredP;
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "building",
          null,
          { timeout: 5_000 },
        );
        await startLiveCapture();
        await pane.getByTestId("phone-deploy-cancel-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "failed",
          null,
          { timeout: 10_000 },
        );
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const capD = await readLiveCapture();
        assert.equal(capD.activeTestId, "phone-deploy-error-title", `expected focus on result heading for RESULT_UNKNOWN: ${JSON.stringify(capD)}`);
        assert.ok(capD.activeDescId.length > 0, `RESULT_UNKNOWN heading must link next-step via aria-describedby: ${JSON.stringify(capD)}`);
        assert.equal(
          capD.activeDescText,
          "Its result could not be saved. Check the phone, or build again.",
          `unexpected RESULT_UNKNOWN describedby next step: ${JSON.stringify(capD)}`,
        );
        assert.equal(capD.currentText, "", `live region must stay quiet so RESULT_UNKNOWN is announced once: ${JSON.stringify(capD)}`);
        assert.equal(
          capD.log.some((t) => /result unknown/i.test(t)),
          false,
          `live region must not double-announce RESULT_UNKNOWN: ${JSON.stringify(capD)}`,
        );
        await page.unroute("**/__vibesquad/device/*/deploy/cancel", unknownRaceRoute);
        releaseBuildResolve();
        await page.close();
      },
    );
  } finally {
    releaseBuildResolve();
    await srv.close();
  }
});

test("idea-3706 (3): single keyboard/scrollbar scroll after layout change counts as user scroll, while scroll anchoring still does not", { skip, timeout: 120_000 }, async (t) => {
  let buildEnteredResolve;
  let buildEnteredP = new Promise((r) => { buildEnteredResolve = r; });
  let releaseBuildResolve;
  let releaseBuildP = new Promise((r) => { releaseBuildResolve = r; });
  let blockBuild = false;

  const shaA = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const shaB = execFileSync("git", ["rev-parse", "HEAD~1"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const srv = await startDeployPhoneServer({
    fakeStepDelayMs: 20,
    builder: async ({ outDir, target }) => {
      if (blockBuild) {
        blockBuild = false;
        buildEnteredResolve();
        await releaseBuildP;
      }
      const apk = path.join(outDir, `VibeSquad-preview-${target}.apk`);
      fs.writeFileSync(apk, "fake-apk-3706-3");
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
        await page.setViewportSize({ width: 900, height: 500 });
        await page.waitForFunction(() => window.innerWidth === 900 && window.innerHeight === 500, null, { timeout: 5_000 });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

        const waitScrollSettled = () =>
          page.evaluate(
            () =>
              new Promise((resolve) => {
                const pos = () => {
                  const p = document.querySelector('[data-testid="phone-panel"]');
                  const c = document.querySelector(".shell-v2-cockpit-center");
                  return `${p ? Math.round(p.scrollTop) : 0}:${c ? Math.round(c.scrollTop) : 0}`;
                };
                let last = pos();
                let sawChange = false;
                let stable = 0;
                let frames = 0;
                const start = performance.now();
                const tick = () => {
                  frames++;
                  const cur = pos();
                  if (cur !== last) {
                    sawChange = true;
                    last = cur;
                    stable = 0;
                  } else if (frames >= 3) {
                    stable++;
                  }
                  if ((sawChange && stable >= 5) || (!sawChange && stable >= 12) || performance.now() - start > 2000) {
                    resolve();
                    return;
                  }
                  requestAnimationFrame(tick);
                };
                requestAnimationFrame(tick);
              }),
          );

        // A. Layout change without a scroll event -> single scrollbar/keyboard scroll must count as user scroll.
        buildEnteredP = new Promise((r) => { buildEnteredResolve = r; });
        releaseBuildP = new Promise((r) => { releaseBuildResolve = r; });
        blockBuild = true;
        await pane.getByTestId("phone-deploy-branch-input").fill(shaA);
        await pane.getByTestId("phone-deploy-start-btn").click();
        await buildEnteredP;
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "building",
          null,
          { timeout: 5_000 },
        );
        await waitScrollSettled();
        // Grow content below the card so panel.scrollHeight increases with no scroll event.
        await page.evaluate(
          () =>
            new Promise((resolve) => {
              const panel = document.querySelector('[data-testid="phone-panel"]');
              const beforeSH = panel.scrollHeight;
              const spacer = document.createElement("div");
              spacer.id = "pp-test-layout-grow-3706";
              spacer.style.height = "120px";
              panel.appendChild(spacer);
              // Wait for layout + ResizeObserver cycle.
              requestAnimationFrame(() =>
                requestAnimationFrame(() => {
                  resolve({ beforeSH, afterSH: panel.scrollHeight });
                }),
              );
            }),
        );
        // Perform a single scroll (like one scrollbar drag / keyboard key) with no wheel event.
        const scrolledTo = await page.evaluate(
          () =>
            new Promise((resolve) => {
              const panel = document.querySelector('[data-testid="phone-panel"]');
              const onScroll = () => {
                panel.removeEventListener("scroll", onScroll);
                resolve(Math.round(panel.scrollTop));
              };
              panel.addEventListener("scroll", onScroll, { passive: true });
              panel.scrollTop = 0;
            }),
        );
        assert.equal(scrolledTo, 0);
        // Wait past the programmatic scroll window in case any auto-scroll guard was still active?
        // No: we already waited for scroll settling above and verify finish does not yank scrollTop back.
        releaseBuildResolve();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
          null,
          { timeout: 10_000 },
        );
        await waitScrollSettled();
        const afterFinishA = await page.evaluate(() => {
          const panel = document.querySelector('[data-testid="phone-panel"]');
          document.getElementById("pp-test-layout-grow-3706")?.remove();
          return panel ? Math.round(panel.scrollTop) : -1;
        });
        assert.equal(
          afterFinishA,
          0,
          `single scroll after layout change must suppress finish auto-scroll: expected 0, got ${afterFinishA}`,
        );

        // B. Real browser scroll anchoring above the viewport must NOT count as a user scroll.
        buildEnteredP = new Promise((r) => { buildEnteredResolve = r; });
        releaseBuildP = new Promise((r) => { releaseBuildResolve = r; });
        blockBuild = true;
        await page.evaluate(() => {
          const panel = document.querySelector('[data-testid="phone-panel"]');
          const center = document.querySelector(".shell-v2-cockpit-center");
          if (center) center.scrollTop = 0;
          if (panel) panel.scrollTop = 0;
        });
        await pane.getByTestId("phone-deploy-branch-input").fill(shaB);
        await pane.getByTestId("phone-deploy-start-btn").click();
        await buildEnteredP;
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "building",
          null,
          { timeout: 5_000 },
        );
        await waitScrollSettled();
        const anchorCheck = await page.evaluate(
          () =>
            new Promise((resolve) => {
              const panel = document.querySelector('[data-testid="phone-panel"]');
              const beforeST = panel.scrollTop;
              let sawScroll = false;
              const onScroll = () => {
                sawScroll = true;
              };
              panel.addEventListener("scroll", onScroll, { passive: true });
              const first = panel.firstElementChild;
              if (first) {
                const spacer = document.createElement("div");
                spacer.id = "pp-test-anchor-spacer-3706";
                spacer.style.height = "140px";
                panel.insertBefore(spacer, first);
              }
              requestAnimationFrame(() =>
                requestAnimationFrame(() => {
                  panel.removeEventListener("scroll", onScroll);
                  resolve({ beforeST: Math.round(beforeST), afterST: Math.round(panel.scrollTop), sawScroll });
                }),
              );
            }),
        );
        assert.ok(
          anchorCheck.beforeST > 0 && anchorCheck.afterST > anchorCheck.beforeST && anchorCheck.sawScroll,
          `expected real browser scroll anchoring event: ${JSON.stringify(anchorCheck)}`,
        );
        releaseBuildResolve();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
          null,
          { timeout: 10_000 },
        );
        await waitScrollSettled();
        const afterFinishB = await page.evaluate(() => {
          const panel = document.querySelector('[data-testid="phone-panel"]');
          const done = document.querySelector('[data-testid="phone-deploy-done"]');
          const pr = panel.getBoundingClientRect();
          const dr = done.getBoundingClientRect();
          document.getElementById("pp-test-anchor-spacer-3706")?.remove();
          return {
            doneTop: Math.round(dr.top),
            doneBottom: Math.round(dr.bottom),
            panelTop: Math.round(pr.top),
            panelBottom: Math.round(pr.bottom),
            topVisible: dr.top >= pr.top - 1 && dr.top <= pr.bottom - 12,
          };
        });
        assert.equal(
          afterFinishB.topVisible,
          true,
          `scroll anchoring must NOT prevent finish auto-scroll: ${JSON.stringify(afterFinishB)}`,
        );
        await page.close();
      },
    );
  } finally {
    releaseBuildResolve();
    await srv.close();
  }
});

test("idea-3706 (4): after a refused start (409 peer busy with no job), a same-branch build found later still scrolls into view", { skip, timeout: 120_000 }, async (t) => {
  const srv = await startDeployPhoneServer({ fakeStepDelayMs: 20 });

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
        await page.setViewportSize({ width: 601, height: 844 });
        await page.waitForFunction(() => window.innerWidth === 601 && window.innerHeight === 844, null, { timeout: 5_000 });
        await page.evaluate(() => {
          const body = document.querySelector(".pp-body");
          if (body) body.scrollTop = 0;
        });
        let returnLaterJob = false;
        let holdPostResolve;
        const holdPostP = new Promise((r) => { holdPostResolve = r; });
        let postEnteredResolve;
        const postEnteredP = new Promise((r) => { postEnteredResolve = r; });

        const deployRoute = async (route) => {
          if (route.request().method() === "POST") {
            postEnteredResolve();
            await holdPostP;
            await route.fulfill({
              status: 409,
              contentType: "application/json",
              body: JSON.stringify({
                code: "DEPLOY_BUSY",
                otherServer: true,
                job: null,
                error: "Another VibeSquad server is using this phone.",
              }),
            });
            return;
          }
          if (returnLaterJob) {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                busy: false,
                otherServer: false,
                job: {
                  jobId: "dep_foundlater01",
                  deviceId: "dev_fakeemulator01",
                  ref: "master",
                  sha: "1234567890abcdef1234567890abcdef12345678",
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
            return;
          }
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ busy: true, otherServer: true, job: null }),
          });
        };
        await page.route("**/__vibesquad/device/*/deploy", deployRoute);
        await page.route("**/__vibesquad/device/*/deploy/dep_foundlater01", (route) =>
          route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              job: {
                jobId: "dep_foundlater01",
                deviceId: "dev_fakeemulator01",
                ref: "master",
                sha: "1234567890abcdef1234567890abcdef12345678",
                phase: "building",
                reusedApk: false,
                startedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                finishedAt: null,
                code: null,
                error: null,
              },
            }),
          }),
        );

        await pane.getByTestId("phone-deploy-branch-input").fill("master");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await postEnteredP;
        // Let the optimistic starting auto-scroll complete (2+ rAFs) before POST refuses.
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
        holdPostResolve();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "busy-other-server",
          null,
          { timeout: 5_000 },
        );

        // Return to the top of .pp-body while scroll tracking is inactive.
        await page.evaluate(() => {
          const body = document.querySelector(".pp-body");
          if (body) body.scrollTop = 0;
        });

        // Now let the next poll discover a real running build on the same branch.
        returnLaterJob = true;
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "building",
          null,
          { timeout: 5_000 },
        );
        await page.evaluate(() =>
          new Promise((resolve) => {
            const body = document.querySelector(".pp-body");
            let last = body ? Math.round(body.scrollTop) : 0;
            let stable = 0;
            let frames = 0;
            const start = performance.now();
            const tick = () => {
              frames++;
              const cur = body ? Math.round(body.scrollTop) : 0;
              if (cur !== last) {
                last = cur;
                stable = 0;
              } else if (frames >= 3) {
                stable++;
              }
              if (stable >= 8 || performance.now() - start > 1500) {
                resolve();
                return;
              }
              requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          }),
        );

        const vis = await page.evaluate(() => {
          const body = document.querySelector(".pp-body");
          const prog = document.querySelector('[data-testid="phone-deploy-progress"]');
          const br = body.getBoundingClientRect();
          const pr = prog.getBoundingClientRect();
          return {
            bodyST: Math.round(body.scrollTop),
            bodyTop: Math.round(br.top),
            bodyBottom: Math.round(br.bottom),
            progTop: Math.round(pr.top),
            progBottom: Math.round(pr.bottom),
            inView: pr.top >= br.top - 1 && pr.bottom <= br.bottom + 1,
          };
        });
        assert.equal(
          vis.inView,
          true,
          `same-branch build found later after refused start must scroll into view: ${JSON.stringify(vis)}`,
        );
        await page.close();
      },
    );
  } finally {
    await srv.close();
  }
});

test("idea-3706 (5): cancel reply that leaves job active drops pending focus move so later unrelated finish does not steal focus from body", { skip, timeout: 120_000 }, async (t) => {
  let buildEnteredResolve;
  const buildEnteredP = new Promise((r) => { buildEnteredResolve = r; });
  let releaseBuildResolve;
  const releaseBuildP = new Promise((r) => { releaseBuildResolve = r; });
  let blockBuild = true;

  const srv = await startDeployPhoneServer({
    fakeStepDelayMs: 20,
    builder: async ({ outDir, target }) => {
      if (blockBuild) {
        blockBuild = false;
        buildEnteredResolve();
        await releaseBuildP;
      }
      throw new Error("unrelated build failure");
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

        // Cancel returns 200 OK while job stays active (phase: "installing" so polling continues on base too).
        let cancelReplied = false;
        const activeCancelRoute = async (route) => {
          if (route.request().method() === "POST") {
            const reqBody = route.request().postDataJSON();
            cancelReplied = true;
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                job: {
                  jobId: reqBody.jobId,
                  deviceId: "dev_fakeemulator01",
                  ref: "master",
                  sha: "1234567890abcdef1234567890abcdef12345678",
                  phase: "installing",
                  reusedApk: false,
                  startedAt: new Date(Date.now() - 1000).toISOString(),
                  updatedAt: new Date().toISOString(),
                  finishedAt: null,
                  code: null,
                  error: null,
                },
              }),
            });
            return;
          }
          await route.continue().catch(() => {});
        };
        await page.route("**/__vibesquad/device/*/deploy/cancel", activeCancelRoute);

        await pane.getByTestId("phone-deploy-branch-input").fill("master");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await buildEnteredP;
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "building",
          null,
          { timeout: 5_000 },
        );

        await pane.getByTestId("phone-deploy-cancel-btn").click();
        await page.waitForFunction(
          () => {
            const btn = document.querySelector('[data-testid="phone-deploy-cancel-btn"]');
            return Boolean(btn && !btn.disabled && btn.textContent?.trim() === "Cancel");
          },
          null,
          { timeout: 5_000 },
        );
        assert.equal(cancelReplied, true);

        // Focus rests on body when the build later fails for an unrelated reason.
        await page.evaluate(() => {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        });
        const isBodyBefore = await page.evaluate(() => document.activeElement === document.body);
        assert.equal(isBodyBefore, true);

        await page.unroute("**/__vibesquad/device/*/deploy/cancel", activeCancelRoute);
        releaseBuildResolve();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "failed",
          null,
          { timeout: 10_000 },
        );
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

        const focusAfter = await page.evaluate(() => ({
          isBody: document.activeElement === document.body,
          testId: document.activeElement?.getAttribute?.("data-testid") ?? null,
        }));
        assert.equal(
          focusAfter.isBody,
          true,
          `later unrelated finish must not steal focus after cancel left job active: ${JSON.stringify(focusAfter)}`,
        );
        await page.close();
      },
    );
  } finally {
    releaseBuildResolve();
    await srv.close();
  }
});

test("RESULT_UNKNOWN: card shows warn tone, plain unknown-result wording, top summary, and screen-reader text without claiming failed/succeeded/cancelled", { skip, timeout: 120_000 }, async (t) => {
  const srv = await startDeployPhoneServer({ fakeStepDelayMs: 20 });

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
          routeHandlers: [
            ...SHELL_ROUTES,
            ["**/__vibesquad/device/*/deploy", (route) =>
              route.request().method() === "GET"
                ? route.fulfill({
                    status: 200,
                    contentType: "application/json",
                    body: JSON.stringify({
                      busy: false,
                      otherServer: false,
                      job: {
                        jobId: "dep_unknown01",
                        deviceId: "dev_fakeemulator01",
                        ref: "master",
                        sha: "1234567890abcdef1234567890abcdef12345678",
                        phase: "failed",
                        reusedApk: false,
                        startedAt: new Date(Date.now() - 3000).toISOString(),
                        updatedAt: new Date().toISOString(),
                        finishedAt: new Date().toISOString(),
                        code: "RESULT_UNKNOWN",
                        error: "could not save final job record",
                      },
                    }),
                  })
                : route.continue()],
          ],
          defaultTimeout: 10_000,
        });
        await context.addCookies([
          { name: LOCAL_COOKIE, value: srv.cookieValue, url: baseUrl, httpOnly: true, sameSite: "Strict" },
        ]);

        const pane = await openPhoneStation(page);
        await pane.getByTestId("phone-deploy-error").waitFor();

        const view = await page.evaluate(() => {
          const box = document.querySelector('[data-testid="phone-deploy-error"]');
          const title = document.querySelector('[data-testid="phone-deploy-error-title"]');
          const next = document.querySelector('[data-testid="phone-deploy-error-next"]');
          const top = document.querySelector('[data-testid="phone-deploy-top-status"]');
          const topTextEl = top?.querySelector(".pp-deploy-top-text");
          const live = document.querySelector('[data-testid="phone-deploy-live"]');
          return {
            boxClass: box?.className ?? "",
            title: title?.textContent?.trim() ?? "",
            titleDescId: title?.getAttribute("aria-describedby") ?? "",
            titleDescText: (title?.getAttribute("aria-describedby") ? document.getElementById(title.getAttribute("aria-describedby"))?.textContent?.trim() : "") ?? "",
            next: next?.textContent?.trim() ?? "",
            topText: top?.textContent?.trim() ?? "",
            topClass: top?.className ?? "",
            topTextScrollW: topTextEl ? topTextEl.scrollWidth : 0,
            topTextClientW: topTextEl ? topTextEl.clientWidth : 0,
            live: live?.textContent?.trim() ?? "",
          };
        });

        assert.ok(view.boxClass.includes("pp-deploy-box-warn"), `expected warn box class, got ${view.boxClass}`);
        assert.equal(view.boxClass.includes("pp-deploy-box-err"), false, `must not use error box class, got ${view.boxClass}`);
        assert.equal(view.title, "Build ended, result unknown");
        assert.equal(view.next, "Its result could not be saved. Check the phone, or build again.");
        assert.ok(view.titleDescId.length > 0 && view.titleDescText === view.next, `expected title aria-describedby to link next step: ${JSON.stringify(view)}`);
        assert.ok(view.topClass.includes("is-warn"), `expected warn tone on top status, got ${view.topClass}`);
        assert.ok(view.topText.includes("Result unknown."), `unexpected top status: ${view.topText}`);
        assert.equal(view.topText.includes("Build ended, result unknown."), false, `top status should use short wording: ${view.topText}`);
        assert.ok(
          view.topTextClientW > 0 && view.topTextScrollW <= view.topTextClientW,
          `top status text must not be truncated at 1440x900: scrollWidth=${view.topTextScrollW}, clientWidth=${view.topTextClientW}`,
        );
        assert.equal(view.live, "Build ended, result unknown. Its result could not be saved. Check the phone, or build again.");
        assert.doesNotMatch(
          `${view.title} ${view.next} ${view.topText} ${view.live}`,
          /\b(failed|succeeded|success|cancelled|canceled)\b/i,
        );
        await page.close();
      },
    );
  } finally {
    await srv.close();
  }
});

test("idea-3701/idea-3700/idea-3718: idle panel keyboard scroll (PageDown/Space/End), 1085x640 no body clip, first-arrival More below cue, long branch wrap", { skip, timeout: 120_000 }, async (t) => {
  const srv = await startDeployPhoneServer({ fakeStepDelayMs: 120 });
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
        const waitFrames = (page, count = 2) =>
          page.evaluate(
            (n) =>
              new Promise((resolve) => {
                let left = n;
                const step = () => {
                  if (--left <= 0) resolve();
                  else requestAnimationFrame(step);
                };
                requestAnimationFrame(step);
              }),
            count,
          );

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
        await pane.getByTestId("phone-deploy-card").waitFor({ state: "visible", timeout: 10_000 });
        await page.waitForFunction(() => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live", null, { timeout: 10_000 });
        await page.setViewportSize({ width: 1085, height: 640 });
        await page.waitForFunction(() => innerWidth === 1085 && innerHeight === 640, null, { timeout: 5_000 });

        // Item 2: at 1085x640, .pp-body does not clip the panel bottom.
        await waitFrames(page, 3);
        const liveBody = await page.evaluate(() => {
          const body = document.querySelector(".pp-body");
          const wrap = document.querySelector(".pp-panel-wrap");
          const b = body?.getBoundingClientRect();
          const w = wrap?.getBoundingClientRect();
          return {
            bodySH: body?.scrollHeight || 0,
            bodyCH: body?.clientHeight || 0,
            bodyBottom: b ? Math.round(b.bottom) : 0,
            wrapBottom: w ? Math.round(w.bottom) : 0,
          };
        });
        assert.ok(liveBody.bodySH <= liveBody.bodyCH + 1, `1085x640 .pp-body must not overflow internally: ${JSON.stringify(liveBody)}`);
        assert.ok(liveBody.wrapBottom <= liveBody.bodyBottom + 1, `1085x640 panel must not clip past .pp-body bottom: ${JSON.stringify(liveBody)}`);

        // Item 7: "More below ↓" cue is visible on first arrival (no scroll or resize performed).
        const cueFirst = await pane.getByTestId("phone-panel-scroll-cue").isVisible();
        assert.equal(cueFirst, true, "More below cue must be visible on first arrival at 1085x640");

        // Item 1: Disconnect to show idle panel (.pp-guide-with-deploy), confirm keyboard scroll reaches bottom via PageDown, Space, End.
        await pane.getByTestId("phone-disconnect-btn").click();
        await page.waitForFunction(() => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "ended", null, { timeout: 5_000 });
        await page.waitForFunction(() => {
          const g = document.querySelector('[data-testid="phone-guide-panel"]');
          return Boolean(g && g.scrollHeight > g.clientHeight + 20 && g.getAttribute("tabindex") === "0");
        }, null, { timeout: 5_000 });
        const guideCue = await pane.getByTestId("phone-panel-scroll-cue").isVisible();
        assert.equal(guideCue, true, "idle overflowing panel must show More below cue on arrival");

        await pane.getByTestId("phone-guide-panel").focus();
        await page.keyboard.press("PageDown");
        await page.waitForFunction(() => (document.querySelector('[data-testid="phone-guide-panel"]')?.scrollTop || 0) > 0, null, { timeout: 3_000 });
        const stAfterPageDown = await page.evaluate(() => document.querySelector('[data-testid="phone-guide-panel"]')?.scrollTop || 0);

        await page.evaluate(() => {
          const g = document.querySelector('[data-testid="phone-guide-panel"]');
          if (g) g.scrollTop = 0;
        });
        await waitFrames(page, 2);
        await page.keyboard.press(" ");
        await page.waitForFunction(() => (document.querySelector('[data-testid="phone-guide-panel"]')?.scrollTop || 0) > 0, null, { timeout: 3_000 });
        const stAfterSpace = await page.evaluate(() => document.querySelector('[data-testid="phone-guide-panel"]')?.scrollTop || 0);

        await page.keyboard.press("End");
        await page.waitForFunction(() => {
          const g = document.querySelector('[data-testid="phone-guide-panel"]');
          return Boolean(g && Math.abs(g.scrollHeight - g.clientHeight - g.scrollTop) <= 2);
        }, null, { timeout: 3_000 });
        assert.ok(stAfterPageDown > 0 && stAfterSpace > 0, `expected PageDown (${stAfterPageDown}) and Space (${stAfterSpace}) to scroll idle panel`);

        // Item 10: long branch name lets "You can cancel in a moment." wrap underneath without horizontal overflow.
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForFunction(() => innerWidth === 1440 && innerHeight === 900);
        await pane.getByTestId("phone-connect-btn").click();
        await page.waitForFunction(() => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live", null, { timeout: 10_000 });
        const longBranch = "feature/very-long-branch-name-that-forces-cancel-hint-to-wrap-underneath";
        let releasePost;
        let fulfillDone;
        const postHeld = new Promise((resolve) => { releasePost = resolve; });
        const postSettled = new Promise((resolve) => { fulfillDone = resolve; });
        const holdPostRoute = async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          await postHeld;
          await route.fulfill({ status: 409, json: { ok: false, code: "BUSY", error: "Busy" } }).catch(() => {});
          fulfillDone();
        };
        await page.route("**/__vibesquad/device/*/deploy", holdPostRoute);
        await pane.getByTestId("phone-deploy-branch-input").fill(longBranch);
        await pane.getByTestId("phone-deploy-start-btn").click();
        await pane.getByTestId("phone-deploy-cancel-reason").waitFor({ state: "visible", timeout: 5_000 });
        await waitFrames(page, 2);
        const wrap = await page.evaluate(() => {
          const card = document.querySelector('[data-testid="phone-deploy-card"]');
          const br = document.querySelector('[data-testid="phone-deploy-job-branch"]');
          const rs = document.querySelector('[data-testid="phone-deploy-cancel-reason"]');
          const brR = br?.getBoundingClientRect();
          const rsR = rs?.getBoundingClientRect();
          return {
            reasonText: rs?.textContent || "",
            cardSw: card?.scrollWidth || 0,
            cardCw: card?.clientWidth || 0,
            wrappedBelow: Boolean(brR && rsR && rsR.top >= brR.bottom - 2),
          };
        });
        releasePost();
        await postSettled;
        await page.unroute("**/__vibesquad/device/*/deploy", holdPostRoute);
        assert.match(wrap.reasonText, /You can cancel in a moment\./);
        assert.equal(wrap.wrappedBelow, true, `expected cancel hint to wrap under long branch: ${JSON.stringify(wrap)}`);
        assert.ok(wrap.cardSw <= wrap.cardCw + 1, `deploy card overflowed horizontally: ${JSON.stringify(wrap)}`);
        await page.close();
      },
    );
  } finally {
    await srv.close();
  }
});

test("scroll tracking ignores scroll keys outside cockpit centre and pointerdown on padding/empty space, while honoring scrollbar pointerdown", { skip, timeout: 120_000 }, async (t) => {
  let blockBuild = false;
  let buildEnteredResolve = null;
  let releaseBuildResolve = null;
  let buildEnteredP = Promise.resolve();
  let releaseBuildP = Promise.resolve();
  const shas = [
    execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim(),
    execFileSync("git", ["rev-parse", "HEAD~1"], { cwd: REPO_ROOT, encoding: "utf8" }).trim(),
    execFileSync("git", ["rev-parse", "HEAD~2"], { cwd: REPO_ROOT, encoding: "utf8" }).trim(),
    execFileSync("git", ["rev-parse", "HEAD~3"], { cwd: REPO_ROOT, encoding: "utf8" }).trim(),
  ];
  let shaIdx = 0;
  const srv = await startDeployPhoneServer({
    fakeStepDelayMs: 20,
    builder: async ({ outDir, target }) => {
      if (blockBuild) {
        blockBuild = false;
        buildEnteredResolve?.();
        await releaseBuildP;
      }
      const apk = path.join(outDir, `VibeSquad-preview-${target}.apk`);
      fs.writeFileSync(apk, `fake-apk-scroll-scope-${shaIdx}`);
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
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark", reducedMotion: "no-preference" },
          initScript: SHELL_INIT,
          routeHandlers: SHELL_ROUTES,
          defaultTimeout: 10_000,
        });
        await context.addCookies([{ name: LOCAL_COOKIE, value: srv.cookieValue, url: baseUrl, httpOnly: true, sameSite: "Strict" }]);
        const pane = await openPhoneStation(page);
        await page.setViewportSize({ width: 900, height: 500 });
        await page.waitForFunction(() => window.innerWidth === 900 && window.innerHeight === 500, null, { timeout: 5_000 });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

        const waitScrollSettled = () =>
          page.evaluate(
            () =>
              new Promise((resolve) => {
                const pos = () => {
                  const p = document.querySelector('[data-testid="phone-panel"]');
                  const c = document.querySelector(".shell-v2-cockpit-center");
                  return `${p ? Math.round(p.scrollTop) : 0}:${c ? Math.round(c.scrollTop) : 0}`;
                };
                let last = pos();
                let sawChange = false;
                let stable = 0;
                let frames = 0;
                const start = performance.now();
                const tick = () => {
                  frames++;
                  const cur = pos();
                  if (cur !== last) { sawChange = true; last = cur; stable = 0; }
                  else if (frames >= 3) stable++;
                  if ((sawChange && stable >= 5) || (!sawChange && stable >= 12) || performance.now() - start > 2000) resolve();
                  else requestAnimationFrame(tick);
                };
                requestAnimationFrame(tick);
              }),
          );

        const runCase = async (name) => {
          await page.evaluate(() => {
            const p = document.querySelector('[data-testid="phone-panel"]');
            const c = document.querySelector(".shell-v2-cockpit-center");
            if (p) p.scrollTop = 0;
            if (c) c.scrollTop = 0;
          });
          // Install an in-page hook that fires on the VERY FIRST programmatic scroll event (0ms into the 600ms guard),
          // avoiding any Playwright IPC round-trip delay after click().
          await page.evaluate((actKind) => {
            const p = document.querySelector('[data-testid="phone-panel"]');
            window.__caseResult = null;
            if (!p) return;
            const onFirstScroll = () => {
              const ds = document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state");
              if (!ds || ds === "idle" || ds === "done" || ds === "failed" || ds === "cancelled") return;
              if (p.scrollTop < 2) return;
              p.removeEventListener("scroll", onFirstScroll);
              let meta = { ok: false };
              if (actKind === "outside-keydown") {
                const outside = document.createElement("button");
                outside.id = "pp-test-outside-key-target";
                outside.textContent = "Outside";
                document.body.prepend(outside);
                outside.focus();
                outside.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
                outside.remove();
                meta = { ok: true };
              } else if (actKind === "padding-pointerdown") {
                const r = p.getBoundingClientRect();
                p.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: r.left + 8, clientY: r.top + 8 }));
                meta = { ok: true, x: r.left + 8, y: r.top + 8 };
              } else if (actKind === "inside-keydown") {
                p.setAttribute("tabindex", "-1");
                p.focus();
                p.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
                meta = { ok: true };
              } else if (actKind === "scrollbar-pointerdown") {
                const r = p.getBoundingClientRect();
                const s = window.getComputedStyle(p);
                const bRight = parseFloat(s.borderRightWidth) || 0;
                const x = r.right - bRight - 2;
                const y = r.top + 24;
                p.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: x, clientY: y }));
                meta = { ok: true, x, y };
              }
              const stAtTrigger = Math.round(p.scrollTop);
              p.scrollTo({ top: 0, behavior: "instant" });
              p.dispatchEvent(new Event("scroll"));
              window.__caseResult = { triggered: true, stAtTrigger, beforeReleaseTop: Math.round(p.scrollTop), meta };
            };
            p.addEventListener("scroll", onFirstScroll, { passive: true });
          }, name);
          buildEnteredP = new Promise((r) => { buildEnteredResolve = r; });
          releaseBuildP = new Promise((r) => { releaseBuildResolve = r; });
          blockBuild = true;
          const sha = shas[shaIdx++ % shas.length];
          await pane.getByTestId("phone-deploy-branch-input").fill(sha);
          await pane.getByTestId("phone-deploy-start-btn").click();
          await buildEnteredP;
          const hookResult = await page.evaluate(() => window.__caseResult);
          assert.ok(hookResult?.triggered, `${name}: expected in-page first-scroll hook to trigger during start auto-scroll`);
          releaseBuildResolve();
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
            null,
            { timeout: 10_000 },
          );
          await waitScrollSettled();
          const finalTop = await page.evaluate(() => {
            const p = document.querySelector('[data-testid="phone-panel"]');
            return p ? Math.round(p.scrollTop) : 0;
          });
          return { name, ...hookResult, finalTop };
        };

        // Control check: verify that resetting inside the 600ms guard with NO gesture allows done auto-scroll!
        const control = await runCase("none");
        // Case A: scroll key pressed OUTSIDE .shell-v2-cockpit-center must NOT suppress finish auto-scroll.
        const caseA = await runCase("outside-keydown");
        assert.ok(control.finalTop > control.beforeReleaseTop, `CONTROL failed (no gesture): ${JSON.stringify(control)}`);
        assert.ok(caseA.finalTop > caseA.beforeReleaseTop, `ArrowDown outside cockpit centre must not suppress finish auto-scroll: ${JSON.stringify(caseA)}`);

        // Case B: pointerdown on empty space / padding of .pp-panel (NOT scrollbar) must NOT suppress finish auto-scroll.
        const caseB = await runCase("padding-pointerdown");
        assert.ok(caseB.finalTop > caseB.beforeReleaseTop, `pointerdown on padding/empty space must not suppress finish auto-scroll: ${JSON.stringify(caseB)}`);

        // Case C: scroll key pressed INSIDE .shell-v2-cockpit-center (non-input) MUST suppress finish auto-scroll.
        const caseC = await runCase("inside-keydown");
        assert.equal(caseC.finalTop, caseC.beforeReleaseTop, `ArrowDown inside cockpit centre must suppress finish auto-scroll: ${JSON.stringify(caseC)}`);

        // Case D: if panel has a classic scrollbar gutter (vBar > 1), pointerdown on scrollbar MUST suppress finish auto-scroll.
        const hasClassicScrollbar = await page.evaluate(() => {
          const p = document.querySelector('[data-testid="phone-panel"]');
          if (!p) return false;
          const s = window.getComputedStyle(p);
          const vBar = p.offsetWidth - (parseFloat(s.borderLeftWidth) || 0) - (parseFloat(s.borderRightWidth) || 0) - p.clientWidth;
          return vBar > 1 && p.scrollHeight > p.clientHeight + 1;
        });
        if (hasClassicScrollbar) {
          const caseD = await runCase("scrollbar-pointerdown");
          assert.equal(caseD.finalTop, caseD.beforeReleaseTop, `pointerdown on scrollbar must suppress finish auto-scroll: ${JSON.stringify(caseD)}`);
        }
        await page.close();
      },
    );
  } finally {
    releaseBuildResolve?.();
    await srv.close();
  }
});
