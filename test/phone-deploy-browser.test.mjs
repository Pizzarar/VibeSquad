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

async function captureShots(page, pane, shotDir, stateName) {
  if (!shotDir) return;
  fs.mkdirSync(shotDir, { recursive: true });
  for (const theme of ["dark", "light"]) {
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    for (const vp of [
      { width: 1440, height: 900, tag: "1440" },
      { width: 1085, height: 800, tag: "1085" },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.evaluate(() => {
        const el = document.querySelector('[data-testid="phone-pane"]');
        if (el) {
          el.style.width = "";
          el.style.height = "";
          el.style.maxWidth = "";
        }
      });
      await page.waitForTimeout(80);
      await pane.getByTestId("phone-deploy-card").scrollIntoViewIfNeeded();
      await page.waitForTimeout(40);
      await page.screenshot({ path: path.join(shotDir, `deploy-${stateName}-${theme}-${vp.tag}.png`), animations: "disabled" });
    }
    // 390px narrow layout
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="phone-pane"]');
      if (el) {
        el.style.width = "390px";
        el.style.height = "844px";
        el.style.maxWidth = "390px";
      }
    });
    await page.waitForTimeout(80);
    const overflow390 = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="phone-pane"]');
      return el ? el.scrollWidth > el.clientWidth + 1 : true;
    });
    assert.equal(overflow390, false, `${stateName} (${theme}) 390px must not overflow horizontally`);
    await pane.getByTestId("phone-deploy-card").scrollIntoViewIfNeeded();
    await page.waitForTimeout(40);
    await pane.screenshot({ path: path.join(shotDir, `deploy-${stateName}-${theme}-390.png`), animations: "disabled" });
  }
  // Restore dark 1440x900
  await page.evaluate(() => {
    document.documentElement.setAttribute("data-theme", "dark");
    const el = document.querySelector('[data-testid="phone-pane"]');
    if (el) {
      el.style.width = "";
      el.style.height = "";
      el.style.maxWidth = "";
    }
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(60);
}

test("Try a branch: success (new + reused), failure with details, missing tools, busy, focus separation, and unchanged phone frame", { skip, timeout: 120_000 }, async (t) => {
  const srv = await startDeployPhoneServer({ fakeStepDelayMs: 60 });
  const shotDir = process.env.PHONE_DEPLOY_SHOTS_DIR || null;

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
        const deployCard = pane.getByTestId("phone-deploy-card");
        await deployCard.waitFor();
        assert.equal(await deployCard.getAttribute("data-deploy-state"), "idle");

        // Record baseline phone frame at 1440 and 1085
        const frame1440 = await measureFrame(pane);
        await page.setViewportSize({ width: 1085, height: 800 });
        await page.waitForTimeout(80);
        const frame1085 = await measureFrame(pane);
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(80);

        await captureShots(page, pane, shotDir, "idle");

        // 1. Focus separation: typing in branch field does NOT send keys to the phone
        const branchInput = pane.getByTestId("phone-deploy-branch-input");
        const logBeforeBranchType = srv.fakeHost.controlLog.length;
        await branchInput.click();
        await page.keyboard.type("master");
        await page.waitForTimeout(80);
        assert.equal(await branchInput.inputValue(), "master");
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

        // 2. Success (new build) + verify unchanged frame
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

        await captureShots(page, pane, shotDir, "done");

        // Second run of same branch reuses cached APK
        await pane.getByTestId("phone-deploy-start-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-result-source"]')?.textContent === "Reused saved build",
          null,
          { timeout: 10_000 },
        );

        // 3. Failure with details toggle (fake/fail-building)
        await branchInput.fill("fake/fail-building");
        await pane.getByTestId("phone-deploy-start-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "failed",
          null,
          { timeout: 10_000 },
        );
        assert.equal(await pane.getByTestId("phone-deploy-error-title").innerText(), "The app could not be built");
        assert.equal(await pane.getByTestId("phone-deploy-details").count(), 0, "Details must start collapsed");
        await pane.getByTestId("phone-deploy-details-btn").click();
        const detailsText = await pane.getByTestId("phone-deploy-details").innerText();
        assert.ok(detailsText.includes("fake_broken") || detailsText.includes("FAILED"), `Expected sanitized build error in details, got: ${detailsText}`);
        await assertFrameUnchanged(pane, frame1440, "failed 1440");

        await captureShots(page, pane, shotDir, "failed");

        // 4. Missing Android tools (stub 503 MISSING_TOOLCHAIN)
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
        const missingItems = await pane.getByTestId("phone-deploy-missing-list").locator("li").allInnerTexts();
        assert.equal(missingItems.length, 3);
        assert.ok(missingItems[0].includes("Android SDK"));
        await assertFrameUnchanged(pane, frame1440, "missing-tools 1440");
        await page.setViewportSize({ width: 1085, height: 800 });
        await page.waitForTimeout(80);
        await assertFrameUnchanged(pane, frame1085, "missing-tools 1085");
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(80);

        await captureShots(page, pane, shotDir, "missing-tools");
        await page.unroute("**/__vibesquad/device/*/deploy", missingHandler);

        // 5. DEPLOY_BUSY (409) shows the running job instead of an error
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
        await pane.getByTestId("phone-deploy-progress").waitFor();
        assert.equal(await pane.getByTestId("phone-deploy-error").count(), 0, "DEPLOY_BUSY must show running job, not an error");
        assert.equal(await pane.getByTestId("phone-deploy-job-branch").innerText(), "feature-busy");
        assert.equal(await pane.getByTestId("phone-deploy-status").innerText(), "Building the app…");
        await assertFrameUnchanged(pane, frame1440, "building 1440");
        await page.setViewportSize({ width: 1085, height: 800 });
        await page.waitForTimeout(80);
        await assertFrameUnchanged(pane, frame1085, "building 1085");
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(80);

        await captureShots(page, pane, shotDir, "building");

        await page.unroute("**/__vibesquad/device/*/deploy", busyPostHandler);
        await page.unroute("**/__vibesquad/device/*/deploy/dep_busytest01", busyPollHandler);
      },
    );
  } finally {
    await srv.close();
  }
});

test("Try a branch: cancel, reload during job, double click, and device change with late response", { skip, timeout: 120_000 }, async (t) => {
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

        // 2. Cancel stops the active build cleanly
        await pane.getByTestId("phone-deploy-cancel-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "cancelled",
          null,
          { timeout: 10_000 },
        );
        assert.equal(await pane.getByTestId("phone-deploy-error-title").innerText(), "Build cancelled");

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
        // Switch away to dev_fakeemulator02, then back to trigger dev1 GET, then immediately to dev2
        await paneAfterReload.getByTestId("phone-device-select").selectOption("dev_fakeemulator02");
        await page.waitForTimeout(80);
        await paneAfterReload.getByTestId("phone-device-select").selectOption("dev_fakeemulator01");
        await page.waitForTimeout(50);
        await paneAfterReload.getByTestId("phone-device-select").selectOption("dev_fakeemulator02");
        await page.waitForTimeout(100);
        // Now release the late answer from dev_fakeemulator01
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
