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
import { LocalDeviceHost } from "../server/device-host.mjs";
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

function startPhoneServer({ hostFactory, fakeEnv = true } = {}) {
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevFake = process.env.VS_DEVICE_FAKE;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "vs-phone-p4-home-"));
  process.env.VIBESQUAD_HOME = tmpHome;
  if (fakeEnv) process.env.VS_DEVICE_FAKE = "1";
  else delete process.env.VS_DEVICE_FAKE;
  resetLocalTokenForTest();
  const localToken = getLocalToken();
  const cookieValue = createHash("sha256").update(`vs_local-cookie:${localToken}`).digest("hex");

  const host = hostFactory
    ? hostFactory(tmpHome)
    : createFakeDeviceHost({
        width: 144,
        height: 256,
        fps: 10,
        name: "VS Fake Phone",
        leaseRetryMs: [5, 10],
      });
  const deviceRoutes = createDeviceRoutes({ getHost: () => host });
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

function startFakePhoneServer() {
  return startPhoneServer({ fakeEnv: true });
}

const SHELL_ROUTES = [
  ["**/__vibesquad/device/**", (r) => r.continue()],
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

test("Phone play station streams fake H.264 video, touch/keyboard/role/reset work end-to-end against real device routes", { skip, timeout: 90_000 }, async (t) => {
  const srv = await startFakePhoneServer();
  const shotDir = process.env.PHONE_PANE_SHOTS_DIR || null;

  try {
    await withBrowserSession(
      {
        signal: t.signal,
        workTimeoutMs: 80_000,
        chromium: pw.chromium,
        exe,
        serve: async () => ({ baseUrl: srv.baseUrl, close: async () => {} }),
      },
      async ({ baseUrl, openPage }) => {
        // ---- Desktop 1440x900 ----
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

        // Open Phone play station (in the More stations dropdown on Cockpit)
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
          () => {
            const p = document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase");
            return p && p !== "loading" && p !== "connecting";
          },
          null,
          { timeout: 10_000 },
        );
        const initialPhase = await pane.getAttribute("data-phase");
        if (initialPhase !== "live") {
          const info = await pane.evaluate((el) => ({
            phase: el.getAttribute("data-phase"),
            overlay: el.querySelector('[data-testid="phone-state-overlay"]')?.textContent,
            error: el.querySelector('[data-testid="phone-error-banner"]')?.textContent,
            pill: el.querySelector('[data-testid="phone-status-pill"]')?.textContent,
          }));
          assert.fail(`expected phase=live, got ${JSON.stringify(info)}`);
        }

        // Plainly labeled as a test screen (single badge only — U-m4)
        assert.equal(await pane.getByTestId("phone-fake-badge").innerText(), "Test screen");
        assert.equal(await pane.getByTestId("phone-stage-fake-label").count(), 0, "only one Test screen badge should be shown");
        assert.equal(await pane.getByTestId("phone-resolution").innerText(), "144×256");
        assert.equal(await pane.getByTestId("phone-controller-label").innerText(), "You have control");
        // U-m5: no "IME & mobile" or visible "Frames" counter
        const panelText = await pane.locator(".pp-panel").innerText();
        assert.equal(panelText.includes("IME & mobile"), false, "IME & mobile label must be removed");
        assert.equal(/\bFrames\b/.test(panelText), false, "Frames counter must not be visible text");

        // Wait for WebCodecs VideoDecoder to decode and paint real frames from the fake H.264 stream
        await page.waitForFunction(
          () => Number(document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-frame-count") || "0") >= 2,
          null,
          { timeout: 10_000 },
        );
        const canvasCheck = await page.evaluate(() => {
          const c = document.querySelector('[data-testid="phone-canvas"]');
          const ctx = c.getContext("2d");
          const data = ctx.getImageData(0, 0, c.width, c.height).data;
          let nonZero = 0;
          for (let i = 0; i < data.length; i += 4) {
            if (data[i] !== 0 || data[i + 1] !== 0 || data[i + 2] !== 0) nonZero++;
          }
          return { width: c.width, height: c.height, nonZero };
        });
        assert.equal(canvasCheck.width, 144);
        assert.equal(canvasCheck.height, 256);
        assert.ok(canvasCheck.nonZero > 1000, `expected decoded non-zero pixels on canvas, got ${canvasCheck.nonZero}`);

        // R-M1: Refresh while live updates device list only and keeps stream, phase, and Disconnect intact (both ok and failed /list)
        await pane.getByTestId("phone-refresh-btn").click();
        await page.waitForTimeout(120);
        assert.equal(await pane.getAttribute("data-phase"), "live", "Refresh OK must keep phase=live");
        assert.equal(await pane.getByTestId("phone-disconnect-btn").isVisible(), true, "Disconnect must stay visible after Refresh OK");

        const failListHandler = (route) => route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ code: "HOST_ERROR", error: "device host unavailable" }),
        });
        await page.route("**/__vibesquad/device/list", failListHandler);
        await pane.getByTestId("phone-refresh-btn").click();
        await page.waitForTimeout(120);
        assert.equal(await pane.getAttribute("data-phase"), "live", "Refresh failure must keep phase=live");
        assert.equal(await pane.getByTestId("phone-disconnect-btn").isVisible(), true, "Disconnect must stay visible after Refresh failure");
        await page.unroute("**/__vibesquad/device/list", failListHandler);

        // U-M2: First click on canvas must NOT resize or shift the canvas, and down+up must land at the same device point
        const canvas = pane.getByTestId("phone-canvas");
        const boxBefore = await canvas.boundingBox();
        assert.ok(boxBefore && boxBefore.width > 50 && boxBefore.height > 50);
        const logBeforeClick = srv.fakeHost.controlLog.length;
        await page.mouse.click(boxBefore.x + boxBefore.width * 0.5, boxBefore.y + boxBefore.height * 0.5);
        await pane.getByTestId("phone-focus-bar").waitFor();
        const boxAfter = await canvas.boundingBox();
        assert.ok(boxAfter);
        assert.ok(Math.abs(boxAfter.x - boxBefore.x) < 0.5, `canvas x shifted on focus: ${boxBefore.x} -> ${boxAfter.x}`);
        assert.ok(Math.abs(boxAfter.y - boxBefore.y) < 0.5, `canvas y shifted on focus: ${boxBefore.y} -> ${boxAfter.y}`);
        assert.ok(Math.abs(boxAfter.width - boxBefore.width) < 0.5, `canvas width changed on focus: ${boxBefore.width} -> ${boxAfter.width}`);
        assert.ok(Math.abs(boxAfter.height - boxBefore.height) < 0.5, `canvas height changed on focus: ${boxBefore.height} -> ${boxAfter.height}`);
        await page.waitForTimeout(80);
        const clickTouches = srv.fakeHost.controlLog.slice(logBeforeClick).filter((m) => m.type === "touch");
        const clickDown = clickTouches.find((m) => m.action === 0);
        const clickUp = clickTouches.find((m) => m.action === 1);
        assert.ok(clickDown && clickUp, "first click must produce touch down and up");
        assert.equal(clickDown.x, clickUp.x, `first click down.x (${clickDown.x}) must equal up.x (${clickUp.x})`);
        assert.equal(clickDown.y, clickUp.y, `first click down.y (${clickDown.y}) must equal up.y (${clickUp.y})`);

        // Desktop live focused screenshot
        if (shotDir) {
          fs.mkdirSync(shotDir, { recursive: true });
          await page.screenshot({ path: path.join(shotDir, "live-focused-1440x900.png"), animations: "disabled" });
        }

        // Touch drag on canvas
        await page.mouse.move(boxAfter.x + boxAfter.width * 0.5, boxAfter.y + boxAfter.height * 0.5);
        await page.mouse.down();
        await page.mouse.move(boxAfter.x + boxAfter.width * 0.6, boxAfter.y + boxAfter.height * 0.4);
        await page.mouse.up();

        // Screen keyboard capture + Escape exit (U-m2: focus must not land on Disconnect or body)
        await pane.getByTestId("phone-focus-bar").waitFor();
        await page.keyboard.press("a");
        await page.keyboard.press("Enter");
        await page.keyboard.press("Escape");
        await pane.getByTestId("phone-focus-bar").waitFor({ state: "detached" });
        const afterEsc = await page.evaluate(() => {
          const el = document.activeElement;
          return {
            tag: el?.tagName ?? null,
            testId: el?.getAttribute?.("data-testid") ?? null,
            isBody: !el || el === document.body || el === document.documentElement,
          };
        });
        assert.equal(afterEsc.isBody, false, `Escape must not drop focus to body: ${JSON.stringify(afterEsc)}`);
        assert.notEqual(afterEsc.testId, "phone-disconnect-btn", "Escape must not focus Disconnect");

        // U-m3: Tab from focused screen reaches next real control in one press, never body
        await pane.getByTestId("phone-screen-frame").focus();
        await pane.getByTestId("phone-focus-bar").waitFor();
        await page.keyboard.press("Tab");
        await page.waitForTimeout(50);
        const afterTab = await page.evaluate(() => {
          const el = document.activeElement;
          return {
            tag: el?.tagName ?? null,
            testId: el?.getAttribute?.("data-testid") ?? null,
            isBody: !el || el === document.body || el === document.documentElement,
            visible: !!el && el.getClientRects().length > 0,
          };
        });
        assert.equal(afterTab.isBody, false, `Tab from screen must not land on body: ${JSON.stringify(afterTab)}`);
        assert.equal(afterTab.visible, true, `Tab from screen must land on a visible control: ${JSON.stringify(afterTab)}`);
        assert.notEqual(afterTab.testId, "phone-screen-frame", "Tab must move focus off the screen");

        // IME text input
        await pane.getByTestId("phone-text-input").fill("hello phone");
        await pane.getByTestId("phone-text-send-btn").click();
        assert.equal(await pane.getByTestId("phone-text-input").inputValue(), "");

        // Hardware buttons + Rotate (flips resolution to 256x144!)
        await pane.getByTestId("phone-key-home").click();
        await pane.getByTestId("phone-key-back").click();
        await pane.getByTestId("phone-rotate-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-resolution"]')?.textContent === "256×144",
          null,
          { timeout: 10_000 },
        );

        // U-m6: After Rotate, frame takes landscape aspect ratio and taps still map accurately
        await page.waitForTimeout(100);
        const rotFrameBox = await pane.getByTestId("phone-screen-frame").boundingBox();
        assert.ok(rotFrameBox && rotFrameBox.width > rotFrameBox.height, `rotated frame must be wider than tall: ${JSON.stringify(rotFrameBox)}`);
        const rotAspect = rotFrameBox.width / rotFrameBox.height;
        assert.ok(Math.abs(rotAspect - 256 / 144) < 0.2, `rotated frame aspect ${rotAspect.toFixed(2)} should match ~1.78 (16:9)`);
        if (shotDir) {
          await page.screenshot({ path: path.join(shotDir, "live-rotated-1440x900.png"), animations: "disabled" });
        }
        const rotCanvasBox = await canvas.boundingBox();
        assert.ok(rotCanvasBox);
        const logBeforeRotTap = srv.fakeHost.controlLog.length;
        await page.mouse.click(rotCanvasBox.x + rotCanvasBox.width * 0.75, rotCanvasBox.y + rotCanvasBox.height * 0.25);
        await page.waitForTimeout(80);
        const rotTouch = srv.fakeHost.controlLog.slice(logBeforeRotTap).find((m) => m.type === "touch" && m.action === 0);
        assert.ok(rotTouch, "tap on rotated canvas must reach device");
        assert.equal(rotTouch.width, 256);
        assert.equal(rotTouch.height, 144);
        assert.ok(Math.abs(rotTouch.x - 192) <= 12, `rotated tap x=${rotTouch.x} expected ~192`);
        assert.ok(Math.abs(rotTouch.y - 36) <= 12, `rotated tap y=${rotTouch.y} expected ~36`);
        await page.keyboard.press("Escape");

        // Verify control events arrived at the fake device host
        await page.waitForTimeout(100);
        assert.ok(srv.fakeHost.controlLog.some((m) => m.type === "touch" && m.action === 0), "touch down reached device");
        assert.ok(srv.fakeHost.controlLog.some((m) => m.type === "touch" && m.action === 1), "touch up reached device");
        assert.ok(srv.fakeHost.controlLog.some((m) => m.type === "text" && m.text === "a"), "direct keyboard char reached device");
        assert.ok(srv.fakeHost.controlLog.some((m) => m.type === "text" && m.text === "hello phone"), "IME text reached device");
        assert.ok(srv.fakeHost.controlLog.some((m) => m.type === "key" && m.keycode === 3), "Home key reached device");
        assert.ok(srv.fakeHost.controlLog.some((m) => m.type === "key" && m.keycode === 4), "Back key reached device");
        assert.ok(srv.fakeHost.controlLog.some((m) => m.type === "rotate"), "Rotate reached device");

        // Role release -> view_only -> R-L4 (click & key do not grow controlLog) -> claim -> live
        await pane.getByTestId("phone-release-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "view_only",
          null,
          { timeout: 5_000 },
        );
        assert.equal(await pane.getByTestId("phone-controller-label").innerText(), "No one has control");
        await page.waitForTimeout(80);
        const logBeforeViewOnly = srv.fakeHost.controlLog.length;
        const voBox = await canvas.boundingBox();
        assert.ok(voBox);
        await page.mouse.click(voBox.x + voBox.width * 0.5, voBox.y + voBox.height * 0.5);
        await pane.getByTestId("phone-screen-frame").focus();
        await page.keyboard.press("x");
        await page.keyboard.press("Enter");
        await page.waitForTimeout(100);
        assert.equal(srv.fakeHost.controlLog.length, logBeforeViewOnly, "view-only click and key must not send control events");
        await pane.getByTestId("phone-claim-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live",
          null,
          { timeout: 5_000 },
        );

        // Stuck lease (503 TEARDOWN_FAILED) -> Reset button -> POST /reset -> live again
        srv.fakeHost.fail.stop = 10;
        await pane.getByTestId("phone-disconnect-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "ended",
          null,
          { timeout: 5_000 },
        );
        // Wait for fake lease to settle into stuck
        await new Promise((r) => setTimeout(r, 80));
        // U-m4: Disconnected state has one Connect button, hides side panels, and does not repeat "Disconnected."
        assert.equal(await pane.getByRole("button", { name: "Connect" }).count(), 1, "only one Connect button when disconnected");
        assert.equal(await pane.locator(".pp-panel").count(), 0, "panels must be hidden when disconnected");
        assert.notEqual(
          (await pane.locator(".pp-overlay-msg").innerText()).trim(),
          "Disconnected.",
          "must not repeat Disconnected / Disconnected.",
        );
        await pane.getByTestId("phone-connect-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "stuck",
          null,
          { timeout: 5_000 },
        );
        assert.equal(await pane.getByRole("button", { name: /Reset/i }).count(), 1, "only one Reset button when stuck");
        // Allow teardown to succeed and click Reset
        srv.fakeHost.fail.stop = 0;
        await pane.getByTestId("phone-reset-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live",
          null,
          { timeout: 10_000 },
        );

        // U-m5: At 1100px wide, device name must not be truncated
        await page.setViewportSize({ width: 1100, height: 800 });
        await page.waitForTimeout(100);
        const truncCheck = await page.evaluate(() => {
          const nameEl = document.querySelector('[data-testid="phone-device-name"]');
          return {
            text: nameEl?.textContent || "",
            truncated: !!nameEl && nameEl.scrollWidth > nameEl.clientWidth + 1,
          };
        });
        assert.equal(truncCheck.truncated, false, `device name must not truncate at 1100px wide: ${JSON.stringify(truncCheck)}`);
        await page.setViewportSize({ width: 1440, height: 900 });

        // 390px narrow layout check & screenshot (PhoneCockpit replaces desktop stations at <=600px viewport,
        // so constrain the live PhonePane container to 390x844 to verify the 390px container layout directly).
        await page.evaluate(() => {
          const el = document.querySelector('[data-testid="phone-pane"]');
          if (el) {
            el.style.width = "390px";
            el.style.height = "844px";
            el.style.maxWidth = "390px";
          }
        });
        await page.waitForTimeout(150);
        const mobileLayout = await page.evaluate(() => {
          const el = document.querySelector('[data-testid="phone-pane"]');
          const r = el.getBoundingClientRect();
          return {
            width: Math.round(r.width),
            paneOverflow: el.scrollWidth > el.clientWidth + 1,
          };
        });
        assert.equal(mobileLayout.width, 390);
        assert.equal(mobileLayout.paneOverflow, false, "PhonePane must not overflow horizontally at 390px");
        if (shotDir) {
          await pane.screenshot({ path: path.join(shotDir, "live-390x844.png"), animations: "disabled" });
        }

        // Disconnect cleanly
        await pane.getByTestId("phone-disconnect-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "ended",
          null,
          { timeout: 5_000 },
        );
      },
    );
  } finally {
    await srv.close();
  }
});

test("U-M1 & U-M3: no Android SDK shows plain tools-missing state with Check again, no Disconnect, and >=4.5:1 light-theme button contrast", { skip, timeout: 90_000 }, async (t) => {
  const emptySdkRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vs-phone-no-sdk-"));
  const srv = await startPhoneServer({
    fakeEnv: false,
    hostFactory: () => new LocalDeviceHost({ sdkRoot: emptySdkRoot, env: {} }),
  });
  const shotDir = process.env.PHONE_PANE_SHOTS_DIR || null;

  const expectedCopy =
    "The Android SDK isn't installed on this computer yet. VibeSquad needs it to run an emulator or talk to a phone. Install it, then press Check again.";

  try {
    await withBrowserSession(
      {
        signal: t.signal,
        workTimeoutMs: 80_000,
        chromium: pw.chromium,
        exe,
        serve: async () => ({ baseUrl: srv.baseUrl, close: async () => {} }),
      },
      async ({ baseUrl, openPage }) => {
        for (const theme of ["dark", "light"]) {
          const init = SHELL_INIT.replace('localStorage.setItem("vs.theme", "dark");', `localStorage.setItem("vs.theme", "${theme}");`);
          const { page, context } = await openPage({
            url: `${baseUrl}/?team=vibesquad&focus=1`,
            contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: theme },
            initScript: init,
            routeHandlers: SHELL_ROUTES,
            defaultTimeout: 10_000,
          });
          await context.addCookies([
            { name: LOCAL_COOKIE, value: srv.cookieValue, url: baseUrl, httpOnly: true, sameSite: "Strict" },
          ]);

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
            () => {
              const p = document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase");
              return p && p !== "loading";
            },
            null,
            { timeout: 10_000 },
          );

          assert.equal(await pane.getAttribute("data-phase"), "tools_missing", `${theme}: expected tools_missing phase`);
          assert.equal(await pane.getByTestId("phone-disconnect-btn").count(), 0, `${theme}: Disconnect must not appear without SDK`);
          assert.equal(await pane.locator(".pp-panel").count(), 0, `${theme}: side panels must be hidden without SDK`);
          const overlayMsg = (await pane.locator(".pp-overlay-msg").innerText()).trim();
          assert.equal(overlayMsg, expectedCopy, `${theme}: plain SDK missing copy mismatch`);
          const checkBtn = pane.locator(".pp-overlay").getByRole("button", { name: "Check again" });
          await checkBtn.waitFor({ state: "visible" });

          // U-M3: verify >= 4.5:1 contrast on .pp-overlay .pp-btn in both dark and light themes
          const contrast = await checkBtn.evaluate((btn) => {
            const parseRgb = (s) => {
              const m = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
              return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
            };
            const relLum = ([r, g, b]) => {
              const lin = [r, g, b].map((c) => {
                const v = c / 255;
                return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
              });
              return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
            };
            const st = getComputedStyle(btn);
            const fg = relLum(parseRgb(st.color));
            const bg = relLum(parseRgb(st.backgroundColor));
            const ratio = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
            return { color: st.color, bg: st.backgroundColor, ratio };
          });
          assert.ok(contrast.ratio >= 4.5, `${theme}: Check again contrast ${contrast.ratio.toFixed(2)} < 4.5 (${JSON.stringify(contrast)})`);

          if (shotDir) {
            fs.mkdirSync(shotDir, { recursive: true });
            await page.screenshot({ path: path.join(shotDir, `no-sdk-${theme}-1440x900.png`), animations: "disabled" });
          }
          await context.close();
        }
      },
    );
  } finally {
    await srv.close();
    fs.rmSync(emptySdkRoot, { recursive: true, force: true });
  }
});
