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

async function measureElementContrast(locator) {
  return locator.evaluate((el) => {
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
    const st = getComputedStyle(el);
    const fg = relLum(parseRgb(st.color));
    const bg = relLum(parseRgb(st.backgroundColor));
    return { color: st.color, bg: st.backgroundColor, ratio: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05) };
  });
}

async function measureEnabledButtonsContrast(pane) {
  return pane.evaluate((root) => {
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
    const out = [];
    for (const btn of root.querySelectorAll("button")) {
      if (btn.disabled) continue;
      const rect = btn.getBoundingClientRect();
      const st = getComputedStyle(btn);
      if (rect.width <= 0 || rect.height <= 0 || st.visibility === "hidden" || st.display === "none") continue;
      const fg = relLum(parseRgb(st.color));
      const bg = relLum(parseRgb(st.backgroundColor));
      const ratio = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
      out.push({
        label: (btn.textContent || "").trim(),
        testId: btn.getAttribute("data-testid") || null,
        className: btn.className,
        color: st.color,
        bg: st.backgroundColor,
        ratio: Number(ratio.toFixed(2)),
      });
    }
    return out;
  });
}

async function assertEnabledButtonsContrastInTheme(pane, stateLabel, theme) {
  const buttons = await measureEnabledButtonsContrast(pane);
  assert.ok(buttons.length > 0, `${stateLabel} (${theme}): expected at least one visible enabled button`);
  if (process.env.PHONE_PANE_LOG_CONTRAST === "1") {
    console.log(`CONTRAST ${stateLabel} [${theme}]:`, JSON.stringify(buttons.map((b) => `${b.label}=${b.ratio}:1`)));
  }
  for (const b of buttons) {
    assert.ok(
      b.ratio >= 4.5,
      `${stateLabel} (${theme}): button "${b.label}" (${b.className}) contrast ${b.ratio} < 4.5 (fg=${b.color}, bg=${b.bg})`,
    );
  }
  return buttons;
}

async function assertEnabledButtonsContrastBothThemes(page, pane, stateLabel, { onTheme } = {}) {
  const results = {};
  for (const theme of ["dark", "light"]) {
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    results[theme] = await assertEnabledButtonsContrastInTheme(pane, stateLabel, theme);
    if (onTheme) await onTheme(theme);
  }
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  return results;
}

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
        const passiveWarnings = [];
        page.on("console", (msg) => {
          if (/passive event listener/i.test(msg.text())) passiveWarnings.push(msg.text());
        });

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

        // U-M2 & N1: First click near bottom edge of canvas must NOT resize/shift canvas, bar must NOT overlap canvas, and down+up land at same device point
        const canvas = pane.getByTestId("phone-canvas");
        const boxBefore = await canvas.boundingBox();
        assert.ok(boxBefore && boxBefore.width > 50 && boxBefore.height > 50);
        const logBeforeClick = srv.fakeHost.controlLog.length;
        await page.mouse.click(boxBefore.x + boxBefore.width * 0.5, boxBefore.y + boxBefore.height * 0.94);
        const focusBar = pane.getByTestId("phone-focus-bar");
        await focusBar.waitFor();
        const boxAfter = await canvas.boundingBox();
        const barBox1440 = await focusBar.boundingBox();
        assert.ok(boxAfter && barBox1440);
        assert.ok(Math.abs(boxAfter.x - boxBefore.x) < 0.5, `canvas x shifted on focus: ${boxBefore.x} -> ${boxAfter.x}`);
        assert.ok(Math.abs(boxAfter.y - boxBefore.y) < 0.5, `canvas y shifted on focus: ${boxBefore.y} -> ${boxAfter.y}`);
        assert.ok(Math.abs(boxAfter.width - boxBefore.width) < 0.5, `canvas width changed on focus: ${boxBefore.width} -> ${boxAfter.width}`);
        assert.ok(Math.abs(boxAfter.height - boxBefore.height) < 0.5, `canvas height changed on focus: ${boxBefore.height} -> ${boxAfter.height}`);
        assert.ok(
          barBox1440.y >= boxAfter.y + boxAfter.height - 0.5 || barBox1440.y + barBox1440.height <= boxAfter.y + 0.5,
          `N1: focus bar ${JSON.stringify(barBox1440)} overlaps canvas ${JSON.stringify(boxAfter)} at 1440x900`,
        );
        assert.ok(barBox1440.height <= 40, `N1: focus bar should be one line at 1440x900, got height ${barBox1440.height}`);
        await page.waitForTimeout(80);
        const clickTouches = srv.fakeHost.controlLog.slice(logBeforeClick).filter((m) => m.type === "touch");
        const clickDown = clickTouches.find((m) => m.action === 0);
        const clickUp = clickTouches.find((m) => m.action === 1);
        assert.ok(clickDown && clickUp, "first click near bottom edge must produce touch down and up");
        assert.equal(clickDown.x, clickUp.x, `first click down.x (${clickDown.x}) must equal up.x (${clickUp.x})`);
        assert.equal(clickDown.y, clickUp.y, `first click down.y (${clickDown.y}) must equal up.y (${clickUp.y})`);
        assert.ok(clickDown.y >= 220, `bottom-edge click y=${clickDown.y} expected near bottom of 256px screen`);

        // N3: wheel over canvas uses non-passive listener (no passive warning, sends scroll)
        const logBeforeWheel = srv.fakeHost.controlLog.length;
        await page.mouse.move(boxAfter.x + boxAfter.width * 0.5, boxAfter.y + boxAfter.height * 0.5);
        await page.mouse.wheel(0, 120);
        await page.waitForTimeout(80);
        assert.equal(passiveWarnings.length, 0, `N3: unexpected passive wheel warnings: ${JSON.stringify(passiveWarnings)}`);
        assert.ok(srv.fakeHost.controlLog.slice(logBeforeWheel).some((m) => m.type === "scroll"), "N3: wheel must send scroll");

        // m5 rest: disabled Send button text must have >= 4.5:1 contrast in dark AND light themes
        const darkSendContrast = await measureElementContrast(pane.getByTestId("phone-text-send-btn"));
        assert.ok(darkSendContrast.ratio >= 4.5, `dark disabled Send contrast ${darkSendContrast.ratio.toFixed(2)} < 4.5`);
        await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
        const lightSendContrast = await measureElementContrast(pane.getByTestId("phone-text-send-btn"));
        assert.ok(lightSendContrast.ratio >= 4.5, `light disabled Send contrast ${lightSendContrast.ratio.toFixed(2)} < 4.5`);
        await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));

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

        // IME text input + contrast check across all visible enabled buttons (including enabled Send) in both themes
        await pane.getByTestId("phone-text-input").fill("hello phone");
        await assertEnabledButtonsContrastBothThemes(page, pane, "live-controller");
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

        // Role release -> view_only -> N4 (hide controller-only controls) + R-L4 (click & key do not grow controlLog) -> claim -> live
        await pane.getByTestId("phone-release-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "view_only",
          null,
          { timeout: 5_000 },
        );
        assert.equal(await pane.getByTestId("phone-controller-label").innerText(), "No one has control");
        assert.equal(await pane.getByTestId("phone-claim-btn").isVisible(), true, "N4: Claim control must stay visible for viewer");
        assert.equal(await pane.getByTestId("phone-rotate-btn").count(), 0, "N4: Rotate must be hidden for viewer");
        assert.equal(await pane.getByTestId("phone-key-back").count(), 0, "N4: hardware keys must be hidden for viewer");
        assert.equal(await pane.getByTestId("phone-text-input").count(), 0, "N4: Type text must be hidden for viewer");
        await assertEnabledButtonsContrastBothThemes(page, pane, "viewer", {
          onTheme: async (theme) => {
            if (shotDir) {
              fs.mkdirSync(shotDir, { recursive: true });
              await page.screenshot({ path: path.join(shotDir, `viewer-${theme}-1440x900.png`), animations: "disabled" });
            }
          },
        });
        await page.waitForTimeout(80);
        const logBeforeViewOnly = srv.fakeHost.controlLog.length;
        const voBox = await canvas.boundingBox();
        assert.ok(voBox);
        await page.mouse.click(voBox.x + voBox.width * 0.5, voBox.y + voBox.height * 0.5);
        await page.mouse.move(voBox.x + voBox.width * 0.5, voBox.y + voBox.height * 0.5);
        await page.mouse.wheel(0, 120);
        await page.waitForTimeout(80);
        assert.equal(srv.fakeHost.controlLog.length, logBeforeViewOnly, "view-only click and wheel must not send control events");
        await pane.getByTestId("phone-screen-frame").focus();
        await page.keyboard.press("x");
        await page.keyboard.press("Enter");
        await page.waitForTimeout(100);
        assert.equal(srv.fakeHost.controlLog.length, logBeforeViewOnly, "view-only click, wheel, and key must not send control events");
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
        // Quiet guidance card fills reserved side column without repeating overlay copy or adding buttons
        const endedGuide = pane.getByTestId("phone-guidance");
        await endedGuide.waitFor({ state: "visible" });
        assert.equal(await endedGuide.locator("button").count(), 0, "guidance card must not add buttons");
        const endedOverlayMsg = (await pane.locator(".pp-overlay-msg").innerText()).trim();
        assert.equal((await endedGuide.innerText()).includes(endedOverlayMsg), false, "guidance card must not repeat overlay message");
        await assertEnabledButtonsContrastBothThemes(page, pane, "ended", {
          onTheme: async (theme) => {
            if (shotDir && theme === "dark") {
              fs.mkdirSync(shotDir, { recursive: true });
              await page.screenshot({ path: path.join(shotDir, "ended-dark-1440x900.png"), animations: "disabled" });
            }
          },
        });
        // N2: Stage column stays reserved so phone frame does not jump sideways between disconnected and live
        const stageBeforeConnect = await pane.getByTestId("phone-stage").boundingBox();
        assert.ok(stageBeforeConnect);
        await pane.getByTestId("phone-connect-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "stuck",
          null,
          { timeout: 5_000 },
        );
        assert.equal(await pane.getByRole("button", { name: /Reset/i }).count(), 1, "only one Reset button when stuck");
        await assertEnabledButtonsContrastBothThemes(page, pane, "stuck");
        // Allow teardown to succeed and click Reset
        srv.fakeHost.fail.stop = 0;
        await pane.getByTestId("phone-reset-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live",
          null,
          { timeout: 10_000 },
        );
        const stageAfterConnect = await pane.getByTestId("phone-stage").boundingBox();
        assert.ok(stageAfterConnect);
        assert.ok(
          Math.abs(stageAfterConnect.x - stageBeforeConnect.x) <= 1 && Math.abs(stageAfterConnect.width - stageBeforeConnect.width) <= 1,
          `N2: stage shifted on connect: ${JSON.stringify(stageBeforeConnect)} -> ${JSON.stringify(stageAfterConnect)}`,
        );

        // S-L1: Refresh while POST /session is in flight must stay in connecting and keep Disconnect visible
        // Also verify N2 portrait frame X is identical between disconnected and live.
        await pane.getByTestId("phone-disconnect-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "ended",
          null,
          { timeout: 5_000 },
        );
        const frameBeforeConnect = await pane.getByTestId("phone-screen-frame").boundingBox();
        assert.ok(frameBeforeConnect);
        let releaseDelayedSession;
        let sessionContinued;
        const delayedSessionPromise = new Promise((r) => { releaseDelayedSession = r; });
        const sessionContinuedPromise = new Promise((r) => { sessionContinued = r; });
        const delaySessionHandler = async (route) => {
          await delayedSessionPromise;
          await route.continue();
          sessionContinued();
        };
        await page.route("**/__vibesquad/device/*/session", delaySessionHandler);
        await pane.getByTestId("phone-connect-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "connecting",
          null,
          { timeout: 5_000 },
        );
        assert.equal(await pane.getByTestId("phone-disconnect-btn").isVisible(), true);
        await pane.getByTestId("phone-refresh-btn").click();
        await page.waitForTimeout(120);
        assert.equal(await pane.getAttribute("data-phase"), "connecting", "S-L1: Refresh during connecting must keep phase=connecting");
        assert.equal(await pane.getByTestId("phone-disconnect-btn").isVisible(), true, "S-L1: Disconnect must stay visible during connecting Refresh");
        releaseDelayedSession();
        await sessionContinuedPromise;
        await page.unroute("**/__vibesquad/device/*/session", delaySessionHandler);
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live",
          null,
          { timeout: 10_000 },
        );
        const frameAfterConnect = await pane.getByTestId("phone-screen-frame").boundingBox();
        assert.ok(frameAfterConnect);
        assert.ok(
          Math.abs(frameAfterConnect.x - frameBeforeConnect.x) <= 1 &&
            Math.abs(frameAfterConnect.y - frameBeforeConnect.y) <= 1 &&
            Math.abs(frameAfterConnect.width - frameBeforeConnect.width) <= 1 &&
            Math.abs(frameAfterConnect.height - frameBeforeConnect.height) <= 1,
          `N2: phone frame moved or resized on connect: ${JSON.stringify(frameBeforeConnect)} -> ${JSON.stringify(frameAfterConnect)}`,
        );

        // Refresh while data-phase is "reconnecting" and the retry timer is pending keeps phase and Disconnect
        await pane.getByTestId("phone-disconnect-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "ended",
          null,
          { timeout: 5_000 },
        );
        let failSessionOnce = true;
        const transientSessionHandler = async (route) => {
          if (failSessionOnce) {
            failSessionOnce = false;
            await route.fulfill({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({ code: "TEMP_UNAVAILABLE", error: "transient host error" }),
            });
            return;
          }
          await route.continue();
        };
        await page.route("**/__vibesquad/device/*/session", transientSessionHandler);
        await pane.getByTestId("phone-connect-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "reconnecting",
          null,
          { timeout: 5_000 },
        );
        assert.equal(await pane.getByTestId("phone-disconnect-btn").isVisible(), true, "Disconnect must be visible while reconnecting");
        await pane.getByTestId("phone-refresh-btn").click();
        await page.waitForTimeout(120);
        assert.equal(await pane.getAttribute("data-phase"), "reconnecting", "Refresh during reconnecting timer must keep phase=reconnecting");
        assert.equal(await pane.getByTestId("phone-disconnect-btn").isVisible(), true, "Disconnect must stay visible after Refresh during reconnecting");
        await page.unroute("**/__vibesquad/device/*/session", transientSessionHandler);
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

        // P4b & idea-3658: At 1085x800, 1100x800, 1200x800, and 1440x900, the top bar height and phone frame box
        // are identical across ended, stuck, connecting, reconnecting, live, and viewer; Disconnect is absent/unfocusable when idle.
        const measureFrameAndBar = async () => {
          const frame = await pane.getByTestId("phone-screen-frame").boundingBox();
          const bar = await pane.locator(".pp-bar").boundingBox();
          assert.ok(frame && bar);
          return {
            x: Number(frame.x.toFixed(1)),
            y: Number(frame.y.toFixed(1)),
            width: Number(frame.width.toFixed(1)),
            height: Number(frame.height.toFixed(1)),
            barHeight: Number(bar.height.toFixed(1)),
          };
        };

        const assertOverlayFits = async (label) => {
          const fit = await page.evaluate(() => {
            const ov = document.querySelector('[data-testid="phone-state-overlay"]');
            if (!ov) return null;
            const ovRect = ov.getBoundingClientRect();
            const btn = ov.querySelector("button");
            const btnRect = btn ? btn.getBoundingClientRect() : null;
            return {
              scrollWidth: ov.scrollWidth,
              clientWidth: ov.clientWidth,
              scrollHeight: ov.scrollHeight,
              clientHeight: ov.clientHeight,
              btnFits: !btnRect || (
                btnRect.left >= ovRect.left - 1 &&
                btnRect.right <= ovRect.right + 1 &&
                btnRect.top >= ovRect.top - 1 &&
                btnRect.bottom <= ovRect.bottom + 1
              ),
            };
          });
          assert.ok(fit, `${label}: expected state overlay`);
          assert.ok(fit.scrollWidth <= fit.clientWidth + 1, `${label}: overlay horizontal overflow ${JSON.stringify(fit)}`);
          assert.ok(fit.scrollHeight <= fit.clientHeight + 1, `${label}: overlay vertical overflow ${JSON.stringify(fit)}`);
          assert.equal(fit.btnFits, true, `${label}: overlay button clipped ${JSON.stringify(fit)}`);
        };

        for (const vp of [
          { width: 1085, height: 800 },
          { width: 1100, height: 800 },
          { width: 1200, height: 800 },
          { width: 1440, height: 900 },
        ]) {
          await page.setViewportSize(vp);
          await page.waitForTimeout(100);
          const boxes = {};

          // 1. live
          assert.equal(await pane.getAttribute("data-phase"), "live");
          boxes.live = await measureFrameAndBar();
          if (vp.width === 1085) {
            const canvasBox1085 = await canvas.boundingBox();
            assert.ok(canvasBox1085);
            // idea-3658: height-limited frame follows 144x256 ratio so the live picture fills the frame without side bars
            const videoAspect = 144 / 256;
            const canvasAspect = canvasBox1085.width / canvasBox1085.height;
            const fittedW = videoAspect > canvasAspect ? canvasBox1085.width : canvasBox1085.height * videoAspect;
            const fittedH = videoAspect > canvasAspect ? canvasBox1085.width / videoAspect : canvasBox1085.height;
            assert.ok(
              Math.abs(canvasBox1085.width - fittedW) <= 2 && Math.abs(canvasBox1085.height - fittedH) <= 2,
              `1085x800: live picture (${fittedW.toFixed(1)}x${fittedH.toFixed(1)}) must fill canvas (${canvasBox1085.width.toFixed(1)}x${canvasBox1085.height.toFixed(1)}) within 2px`,
            );
            assert.ok(
              Math.abs((boxes.live.width - 12) - canvasBox1085.width) <= 1.5 &&
                Math.abs((boxes.live.height - 12) - canvasBox1085.height) <= 1.5,
              `1085x800: canvas ${JSON.stringify(canvasBox1085)} must fill frame inner box ${JSON.stringify(boxes.live)}`,
            );
            // Verify touch mapping still matches the visible picture at 1085 wide
            const logBefore1085Tap = srv.fakeHost.controlLog.length;
            await page.mouse.click(canvasBox1085.x + canvasBox1085.width * 0.25, canvasBox1085.y + canvasBox1085.height * 0.75);
            await page.waitForTimeout(80);
            const tap1085 = srv.fakeHost.controlLog.slice(logBefore1085Tap).find((m) => m.type === "touch" && m.action === 0);
            assert.ok(tap1085, "1085x800: tap on live canvas must reach device");
            assert.ok(Math.abs(tap1085.x - 36) <= 6, `1085x800 tap x=${tap1085.x} expected ~36`);
            assert.ok(Math.abs(tap1085.y - 192) <= 6, `1085x800 tap y=${tap1085.y} expected ~192`);
            await page.keyboard.press("Escape");
          }
          if (shotDir && (vp.width === 1085 || vp.width === 1100)) {
            fs.mkdirSync(shotDir, { recursive: true });
            await page.screenshot({ path: path.join(shotDir, `live-dark-${vp.width}x${vp.height}.png`), animations: "disabled" });
          }

          // 2. viewer (view_only)
          await pane.getByTestId("phone-release-btn").click();
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "view_only",
            null,
            { timeout: 5_000 },
          );
          boxes.viewer = await measureFrameAndBar();
          await pane.getByTestId("phone-claim-btn").click();
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live",
            null,
            { timeout: 5_000 },
          );

          // 3. ended (also verify Disconnect is absent to users and skipped by Tab)
          srv.fakeHost.fail.stop = 10;
          await pane.getByTestId("phone-disconnect-btn").click();
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "ended",
            null,
            { timeout: 5_000 },
          );
          await new Promise((r) => setTimeout(r, 80));
          assert.equal(await pane.getByTestId("phone-disconnect-btn").count(), 0, `${vp.width}: Disconnect button must be absent when ended`);
          assert.equal(await pane.getByRole("button", { name: "Disconnect" }).count(), 0, `${vp.width}: Disconnect role must be absent when ended`);
          await pane.getByTestId("phone-device-select").focus();
          await page.keyboard.press("Tab");
          const tabAfterSelect = await page.evaluate(() => document.activeElement?.getAttribute?.("data-testid") ?? null);
          assert.equal(tabAfterSelect, "phone-refresh-btn", `${vp.width}: Tab from device select when idle must go straight to Refresh`);
          boxes.ended = await measureFrameAndBar();
          if (vp.width === 1085) {
            await assertOverlayFits("1085x800 ended");
          }
          if (shotDir && (vp.width === 1085 || vp.width === 1100)) {
            fs.mkdirSync(shotDir, { recursive: true });
            await page.screenshot({ path: path.join(shotDir, `ended-dark-${vp.width}x${vp.height}.png`), animations: "disabled" });
          }

          // 4. stuck
          await pane.getByTestId("phone-connect-btn").click();
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "stuck",
            null,
            { timeout: 5_000 },
          );
          boxes.stuck = await measureFrameAndBar();
          if (vp.width === 1085) {
            await assertOverlayFits("1085x800 stuck");
          }

          // 5. connecting (intercept /session while Reset reconnects)
          srv.fakeHost.fail.stop = 0;
          let releaseVpSession;
          let vpSessionDone;
          const vpSessionWait = new Promise((r) => { releaseVpSession = r; });
          const vpSessionContinued = new Promise((r) => { vpSessionDone = r; });
          const vpDelayHandler = async (route) => {
            await vpSessionWait;
            await route.continue();
            vpSessionDone();
          };
          await page.route("**/__vibesquad/device/*/session", vpDelayHandler);
          await pane.getByTestId("phone-reset-btn").click();
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "connecting",
            null,
            { timeout: 5_000 },
          );
          const connectingGuideText = await pane.getByTestId("phone-guidance").innerText();
          assert.equal(
            connectingGuideText.includes("with control"),
            true,
            `${vp.width}: connecting guidance must qualify control for viewers, got: ${connectingGuideText}`,
          );
          boxes.connecting = await measureFrameAndBar();
          releaseVpSession();
          await vpSessionContinued;
          await page.unroute("**/__vibesquad/device/*/session", vpDelayHandler);
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live",
            null,
            { timeout: 10_000 },
          );

          // 6. reconnecting
          await pane.getByTestId("phone-disconnect-btn").click();
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "ended",
            null,
            { timeout: 5_000 },
          );
          let failVpOnce = true;
          const vpTransientHandler = async (route) => {
            if (failVpOnce) {
              failVpOnce = false;
              await route.fulfill({
                status: 503,
                contentType: "application/json",
                body: JSON.stringify({ code: "TEMP_UNAVAILABLE", error: "transient host error" }),
              });
              return;
            }
            await route.continue();
          };
          await page.route("**/__vibesquad/device/*/session", vpTransientHandler);
          await pane.getByTestId("phone-connect-btn").click();
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "reconnecting",
            null,
            { timeout: 5_000 },
          );
          boxes.reconnecting = await measureFrameAndBar();
          await page.unroute("**/__vibesquad/device/*/session", vpTransientHandler);
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live",
            null,
            { timeout: 10_000 },
          );

          if (process.env.PHONE_PANE_LOG_BOXES === "1") {
            console.log(`BOXES ${vp.width}x${vp.height}:`, JSON.stringify(boxes));
          }

          const ref = boxes.live;
          for (const state of ["ended", "stuck", "connecting", "reconnecting", "live", "viewer"]) {
            const b = boxes[state];
            assert.ok(
              Math.abs(b.x - ref.x) <= 0.5 &&
                Math.abs(b.y - ref.y) <= 0.5 &&
                Math.abs(b.width - ref.width) <= 0.5 &&
                Math.abs(b.height - ref.height) <= 0.5 &&
                Math.abs(b.barHeight - ref.barHeight) <= 0.5,
              `${vp.width}x${vp.height}: ${state} box ${JSON.stringify(b)} != live ${JSON.stringify(ref)}`,
            );
          }
        }

        // idea-3658 follow-up: Landscape at 1085x800 and 1100x800 fills the frame within 2px with no overflow
        await pane.getByTestId("phone-rotate-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-resolution"]')?.textContent === "256×144",
          null,
          { timeout: 10_000 },
        );
        for (const vp of [
          { width: 1085, height: 800 },
          { width: 1100, height: 800 },
        ]) {
          await page.setViewportSize(vp);
          await page.waitForTimeout(100);
          const wrapBox = await pane.locator(".pp-frame-wrap").boundingBox();
          const frameBox = await pane.getByTestId("phone-screen-frame").boundingBox();
          const canvasBox = await canvas.boundingBox();
          assert.ok(wrapBox && frameBox && canvasBox);
          assert.ok(
            frameBox.width <= wrapBox.width + 1 && frameBox.height <= wrapBox.height + 1,
            `landscape ${vp.width}x${vp.height}: frame ${JSON.stringify(frameBox)} overflows wrap ${JSON.stringify(wrapBox)}`,
          );
          assert.ok(
            Math.abs((frameBox.width - 12) - canvasBox.width) <= 1.5 &&
              Math.abs((frameBox.height - 12) - canvasBox.height) <= 1.5,
            `landscape ${vp.width}x${vp.height}: canvas ${JSON.stringify(canvasBox)} must fill frame inner box ${JSON.stringify(frameBox)}`,
          );
          const videoAspect = 256 / 144;
          const canvasAspect = canvasBox.width / canvasBox.height;
          const fittedW = videoAspect > canvasAspect ? canvasBox.width : canvasBox.height * videoAspect;
          const fittedH = videoAspect > canvasAspect ? canvasBox.width / videoAspect : canvasBox.height;
          assert.ok(
            Math.abs(canvasBox.width - fittedW) <= 2 && Math.abs(canvasBox.height - fittedH) <= 2,
            `landscape ${vp.width}x${vp.height}: picture (${fittedW.toFixed(1)}x${fittedH.toFixed(1)}) must fill canvas (${canvasBox.width.toFixed(1)}x${canvasBox.height.toFixed(1)}) within 2px`,
          );
        }
        // Rotate back to portrait
        await pane.getByTestId("phone-rotate-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-resolution"]')?.textContent === "144×256",
          null,
          { timeout: 10_000 },
        );

        // idea-3658 follow-up: Stuck overlay at a short window height keeps title reachable at scrollTop=0 and button clickable after scrolling
        await page.setViewportSize({ width: 1085, height: 520 });
        await page.waitForTimeout(100);
        srv.fakeHost.fail.stop = 10;
        await pane.getByTestId("phone-disconnect-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "ended",
          null,
          { timeout: 5_000 },
        );
        await new Promise((r) => setTimeout(r, 80));
        await pane.getByTestId("phone-connect-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "stuck",
          null,
          { timeout: 5_000 },
        );
        await page.waitForTimeout(80);
        const shortStuckCheck = await page.evaluate(() => {
          const ov = document.querySelector('[data-testid="phone-state-overlay"]');
          const title = ov?.querySelector(".pp-overlay-title");
          if (!ov || !title) return null;
          ov.scrollTop = 0;
          const ovRect = ov.getBoundingClientRect();
          const titleRect = title.getBoundingClientRect();
          return {
            scrollHeight: ov.scrollHeight,
            clientHeight: ov.clientHeight,
            titleTop: Number(titleRect.top.toFixed(1)),
            ovTop: Number(ovRect.top.toFixed(1)),
            titleReachable: titleRect.top >= ovRect.top - 1 && titleRect.bottom <= ovRect.bottom + 1,
          };
        });
        assert.ok(shortStuckCheck, "short stuck check expected overlay and title");
        assert.equal(shortStuckCheck.titleReachable, true, `short stuck overlay title must be reachable at top: ${JSON.stringify(shortStuckCheck)}`);
        srv.fakeHost.fail.stop = 0;
        const resetBtn = pane.getByTestId("phone-reset-btn");
        await resetBtn.scrollIntoViewIfNeeded();
        await resetBtn.click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live",
          null,
          { timeout: 10_000 },
        );
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(100);

        // 390px narrow layout check & N1 focus-bar + bottom-edge tap check & screenshot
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

        // N1 at 390: live frame keeps full 260px width, canvas box identical before/after focus, focus bar single-line and non-overlapping, bottom-edge tap hits same point
        const liveFrame390 = await pane.getByTestId("phone-screen-frame").boundingBox();
        assert.ok(liveFrame390 && liveFrame390.width >= 245, `390 live phone frame should keep ~260px width, got ${JSON.stringify(liveFrame390)}`);
        const box390Before = await canvas.boundingBox();
        assert.ok(box390Before && box390Before.width > 50 && box390Before.height > 50);
        const log390Before = srv.fakeHost.controlLog.length;
        await page.mouse.click(box390Before.x + box390Before.width * 0.5, box390Before.y + box390Before.height * 0.92);
        await focusBar.waitFor();
        const box390After = await canvas.boundingBox();
        const barBox390 = await focusBar.boundingBox();
        assert.ok(box390After && barBox390);
        assert.ok(Math.abs(box390After.x - box390Before.x) < 0.5, `390 canvas x shifted on focus: ${box390Before.x} -> ${box390After.x}`);
        assert.ok(Math.abs(box390After.y - box390Before.y) < 0.5, `390 canvas y shifted on focus: ${box390Before.y} -> ${box390After.y}`);
        assert.ok(Math.abs(box390After.width - box390Before.width) < 0.5, `390 canvas width changed on focus: ${box390Before.width} -> ${box390After.width}`);
        assert.ok(Math.abs(box390After.height - box390Before.height) < 0.5, `390 canvas height changed on focus: ${box390Before.height} -> ${box390After.height}`);
        assert.ok(
          barBox390.y >= box390After.y + box390After.height - 0.5 || barBox390.y + barBox390.height <= box390After.y + 0.5,
          `N1: focus bar ${JSON.stringify(barBox390)} overlaps canvas ${JSON.stringify(box390After)} at 390px`,
        );
        assert.ok(barBox390.height <= 40, `N1: focus bar must be one line at 390px, got height ${barBox390.height}`);
        await page.waitForTimeout(80);
        const touches390 = srv.fakeHost.controlLog.slice(log390Before).filter((m) => m.type === "touch");
        const down390 = touches390.find((m) => m.action === 0);
        const up390 = touches390.find((m) => m.action === 1);
        assert.ok(down390 && up390, "390 bottom-edge tap must produce touch down and up");
        assert.equal(down390.x, up390.x, `390 bottom-edge tap down.x (${down390.x}) !== up.x (${up390.x})`);
        assert.equal(down390.y, up390.y, `390 bottom-edge tap down.y (${down390.y}) !== up.y (${up390.y})`);
        if (shotDir) {
          await pane.screenshot({ path: path.join(shotDir, "live-focused-390x844.png"), animations: "disabled" });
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
          assert.equal(await pane.getByTestId("phone-status-pill").innerText(), "Android SDK missing", `${theme}: N4 pill text mismatch`);
          assert.equal(await pane.getByTestId("phone-disconnect-btn").count(), 0, `${theme}: Disconnect must not appear without SDK`);
          assert.equal(await pane.locator(".pp-panel").count(), 0, `${theme}: side panels must be hidden without SDK`);
          const overlayMsg = (await pane.locator(".pp-overlay-msg").innerText()).trim();
          assert.equal(overlayMsg, expectedCopy, `${theme}: plain SDK missing copy mismatch`);
          const checkBtn = pane.locator(".pp-overlay").getByRole("button", { name: "Check again" });
          await checkBtn.waitFor({ state: "visible" });

          // U-M3 + item 1: verify >= 4.5:1 contrast on every visible enabled button in both dark and light themes
          await assertEnabledButtonsContrastInTheme(pane, "no-sdk", theme);
          const contrast = await measureElementContrast(checkBtn);
          assert.ok(contrast.ratio >= 4.5, `${theme}: Check again contrast ${contrast.ratio.toFixed(2)} < 4.5 (${JSON.stringify(contrast)})`);

          // Item 2: guidance card appears in the reserved side column with accurate Android SDK setup guidance
          const noSdkGuide = pane.getByTestId("phone-guidance");
          await noSdkGuide.waitFor({ state: "visible" });
          assert.equal(await noSdkGuide.locator("button").count(), 0, `${theme}: guidance card must not contain buttons`);
          const noSdkGuideText = await noSdkGuide.innerText();
          assert.equal(noSdkGuideText.includes(expectedCopy), false, `${theme}: guidance must not repeat SDK missing copy`);
          assert.equal(
            noSdkGuideText.includes("Ask in chat to have the Android tools installed on this computer."),
            true,
            `${theme}: guidance must mention chat install`,
          );
          assert.equal(
            noSdkGuideText.includes("If you already have the Android SDK, set VS_DEVICE_SDK_ROOT to its folder for VibeSquad."),
            true,
            `${theme}: guidance must mention VS_DEVICE_SDK_ROOT`,
          );
          assert.equal(noSdkGuideText.includes("PATH"), false, `${theme}: guidance must not mention PATH`);

          if (shotDir) {
            fs.mkdirSync(shotDir, { recursive: true });
            await page.screenshot({ path: path.join(shotDir, `no-sdk-${theme}-1440x900.png`), animations: "disabled" });
          }

          if (theme === "dark") {
            await page.evaluate(() => {
              const el = document.querySelector('[data-testid="phone-pane"]');
              if (el) {
                el.style.width = "390px";
                el.style.height = "680px";
                el.style.maxWidth = "390px";
              }
            });
            await page.waitForTimeout(150);
            const narrowCheck = await page.evaluate(() => {
              const el = document.querySelector('[data-testid="phone-pane"]');
              const guide = el?.querySelector('[data-testid="phone-guidance"]');
              const body = el?.querySelector(".pp-body");
              const er = el.getBoundingClientRect();
              const gr = guide.getBoundingClientRect();
              const br = body.getBoundingClientRect();
              const visibleBottom = Math.min(br.bottom, window.innerHeight);
              return {
                width: Math.round(er.width),
                paneOverflowX: el.scrollWidth > el.clientWidth + 1,
                guideVisibleWithoutScroll: gr.top >= br.top - 1 && gr.bottom <= visibleBottom + 1,
                guideBottom: Math.round(gr.bottom),
                visibleBottom: Math.round(visibleBottom),
                bodyScrollHeight: body.scrollHeight,
                bodyClientHeight: body.clientHeight,
              };
            });
            assert.equal(narrowCheck.width, 390);
            assert.equal(narrowCheck.paneOverflowX, false, `no-sdk 390px must not overflow horizontally: ${JSON.stringify(narrowCheck)}`);
            assert.equal(
              narrowCheck.guideVisibleWithoutScroll,
              true,
              `no-sdk 390px guidance must be visible without scrolling: ${JSON.stringify(narrowCheck)}`,
            );
            if (shotDir) {
              await pane.screenshot({ path: path.join(shotDir, "no-sdk-dark-390x680.png"), animations: "disabled" });
            }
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

test("S-L3/L4: component coverage with stubbed VideoDecoder & WebSocket (delta decode, closed-socket pointer teardown, configure-throw decoder close)", { skip, timeout: 90_000 }, async (t) => {
  const srv = await startPhoneServer({
    fakeEnv: true,
    hostFactory: () =>
      createFakeDeviceHost({
        width: 144,
        height: 256,
        fps: 10,
        name: "VS Fake Phone",
        leaseRetryMs: [5, 10],
        devices: [
          { id: "dev_fakeemulator01", serial: "dev_fakeemulator01", state: "device", kind: "emulator" },
          { id: "dev_fakeemulator02", serial: "dev_fakeemulator02", state: "device", kind: "emulator" },
        ],
      }),
  });

  const STUB_INIT = `
    ${SHELL_INIT}
    window.__phoneTest = {
      sockets: [],
      decoders: [],
      decodedChunks: [],
      sentBySocket: [],
      failNextConfigure: false,
      dropRealBinary: true,
    };
    window.EncodedVideoChunk = class FakeEncodedVideoChunk {
      constructor(init) {
        this.type = init.type;
        this.timestamp = init.timestamp;
        this.data = init.data;
      }
    };
    window.VideoDecoder = class FakeVideoDecoder {
      constructor(init) {
        this.init = init;
        this.state = "unconfigured";
        this.decodeQueueSize = 0;
        this.closedCount = 0;
        window.__phoneTest.decoders.push(this);
      }
      configure(cfg) {
        if (window.__phoneTest.failNextConfigure) {
          window.__phoneTest.failNextConfigure = false;
          throw new Error("simulated unsupported codec");
        }
        this.config = cfg;
        this.state = "configured";
      }
      decode(chunk) {
        window.__phoneTest.decodedChunks.push({ type: chunk.type, timestamp: chunk.timestamp });
      }
      close() {
        this.state = "closed";
        this.closedCount++;
      }
    };
    const OrigWS = window.WebSocket;
    window.WebSocket = class WrappedWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      constructor(url, protocols) {
        this._idx = window.__phoneTest.sockets.length;
        this._sent = [];
        this._forcedClosed = false;
        window.__phoneTest.sentBySocket.push(this._sent);
        this._inner = new OrigWS(url, protocols);
        this._inner.binaryType = "arraybuffer";
        this.onopen = null;
        this.onmessage = null;
        this.onerror = null;
        this.onclose = null;
        this._inner.onopen = (ev) => this.onopen && this.onopen(ev);
        this._inner.onmessage = (ev) => {
          if (ev.data instanceof ArrayBuffer && window.__phoneTest.dropRealBinary) return;
          this.onmessage && this.onmessage(ev);
        };
        this._inner.onerror = (ev) => this.onerror && this.onerror(ev);
        this._inner.onclose = (ev) => this.onclose && this.onclose(ev);
        window.__phoneTest.sockets.push(this);
      }
      get readyState() {
        return this._forcedClosed ? 3 : this._inner.readyState;
      }
      set binaryType(v) { this._inner.binaryType = v; }
      get binaryType() { return this._inner.binaryType; }
      send(data) {
        this._sent.push({ data, readyStateAtSend: this.readyState });
        if (!this._forcedClosed) this._inner.send(data);
      }
      close(code, reason) {
        this._inner.close(code, reason);
      }
      _forceClosedWithoutEvent() {
        this._forcedClosed = true;
        this._inner.onclose = null;
        this._inner.close(1000, "test-force-close");
      }
      _injectMessage(data) {
        if (this.onmessage) this.onmessage({ data });
      }
    };
  `;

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
        const { page, context } = await openPage({
          url: `${baseUrl}/?team=vibesquad&focus=1`,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: STUB_INIT,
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
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live",
          null,
          { timeout: 10_000 },
        );

        // 1. S-L3: Delta before keyframe is dropped; keyframe decodes as "key"; subsequent delta decodes as "delta"
        const decodeResult = await page.evaluate(() => {
          const makeFrame = (keyframe, pts) => {
            const buf = new Uint8Array(15);
            buf[0] = 1; // VIDEO_FRAME_KIND
            buf[1] = keyframe ? 1 : 0;
            new DataView(buf.buffer).setBigUint64(2, BigInt(pts), false);
            buf.set([0, 0, 0, 1, keyframe ? 0x65 : 0x41], 10);
            return buf.buffer;
          };
          const ws = window.__phoneTest.sockets[window.__phoneTest.sockets.length - 1];
          ws._injectMessage(makeFrame(false, 1000)); // delta before keyframe -> must drop
          ws._injectMessage(makeFrame(true, 2000));  // keyframe -> must decode as "key"
          ws._injectMessage(makeFrame(false, 3000)); // delta after keyframe -> must decode as "delta"
          return [...window.__phoneTest.decodedChunks];
        });
        assert.deepEqual(
          decodeResult,
          [
            { type: "key", timestamp: 2000 },
            { type: "delta", timestamp: 3000 },
          ],
          `S-L3: expected key then delta chunk, got ${JSON.stringify(decodeResult)}`,
        );

        // 2. S-L3/L4: Teardown on a closed socket clears pointer slots and does not send touch-up on the closed socket
        const canvas = pane.getByTestId("phone-canvas");
        const box = await canvas.boundingBox();
        assert.ok(box);
        // Dispatch pointerdown directly on canvas (leaves pointer 101 held in slot 0)
        await canvas.dispatchEvent("pointerdown", {
          pointerId: 101,
          pointerType: "mouse",
          button: 0,
          clientX: box.x + box.width * 0.5,
          clientY: box.y + box.height * 0.5,
          pressure: 1,
        });
        await page.waitForTimeout(40);
        // Force socket 0 CLOSED without firing onclose, then switch device via select -> triggers connectToDevice teardown
        await page.evaluate(() => {
          window.__phoneTest.sockets[0]._forceClosedWithoutEvent();
        });
        await pane.getByTestId("phone-device-select").selectOption("dev_fakeemulator02");
        await page.waitForFunction(
          () => window.__phoneTest.sockets.length >= 2 && document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live",
          null,
          { timeout: 10_000 },
        );
        // Press pointer 202 down on device 2 — must get slot p:0 (proving slot 0 was cleared during closed-socket teardown)
        await canvas.dispatchEvent("pointerdown", {
          pointerId: 202,
          pointerType: "mouse",
          button: 0,
          clientX: box.x + box.width * 0.5,
          clientY: box.y + box.height * 0.5,
          pressure: 1,
        });
        await page.waitForTimeout(40);
        const pointerCheck = await page.evaluate(() => {
          const parseSent = (idx) =>
            (window.__phoneTest.sentBySocket[idx] || []).map((e) => ({
              msg: JSON.parse(e.data),
              readyStateAtSend: e.readyStateAtSend,
            }));
          const s0 = parseSent(0);
          const s1 = parseSent(1);
          return {
            s0Ups: s0.filter((e) => e.msg.t === "touch" && e.msg.a === "up"),
            s1FirstDown: s1.find((e) => e.msg.t === "touch" && e.msg.a === "down")?.msg ?? null,
          };
        });
        assert.equal(pointerCheck.s0Ups.length, 0, "must not send touch-up on an already-closed socket");
        assert.equal(pointerCheck.s1FirstDown?.p, 0, `pointer slot 0 must be cleared on closed-socket teardown, got ${JSON.stringify(pointerCheck.s1FirstDown)}`);

        // 3. S-L3/L4: VideoDecoder is closed when configure() throws, and error notice is plain text
        const throwCheck = await page.evaluate(() => {
          const beforeCount = window.__phoneTest.decoders.length;
          window.__phoneTest.failNextConfigure = true;
          const ws = window.__phoneTest.sockets[window.__phoneTest.sockets.length - 1];
          ws._injectMessage(JSON.stringify({ t: "config", codec: "avc1.42C01E", width: 144, height: 256, name: "VS Fake Phone" }));
          const created = window.__phoneTest.decoders.slice(beforeCount);
          return created.map((d) => ({ state: d.state, closedCount: d.closedCount }));
        });
        assert.equal(throwCheck.length, 1, "expected one VideoDecoder created for config");
        assert.equal(throwCheck[0].state, "closed", "decoder must be closed when configure throws");
        assert.equal(throwCheck[0].closedCount, 1, "decoder.close() must be called once when configure throws");
        const errText = await pane.getByTestId("phone-error-banner").innerText();
        assert.equal(errText.includes("Video decoder error:"), false, `error banner must be plain English, got: ${errText}`);

        // 4. idea-3658 follow-up: 1080x2400 tall phone ratio fills frame within 2px at 1085x800 and 1100x800 with no overflow
        await page.evaluate(() => {
          const ws = window.__phoneTest.sockets[window.__phoneTest.sockets.length - 1];
          ws._injectMessage(JSON.stringify({ t: "config", codec: "avc1.42C01E", width: 1080, height: 2400, name: "Tall Phone" }));
        });
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-resolution"]')?.textContent === "1080×2400",
          null,
          { timeout: 5_000 },
        );
        for (const vp of [
          { width: 1085, height: 800 },
          { width: 1100, height: 800 },
        ]) {
          await page.setViewportSize(vp);
          await page.waitForTimeout(100);
          const wrapBox = await pane.locator(".pp-frame-wrap").boundingBox();
          const frameBox = await pane.getByTestId("phone-screen-frame").boundingBox();
          const canvasBox = await canvas.boundingBox();
          assert.ok(wrapBox && frameBox && canvasBox);
          assert.ok(
            frameBox.width <= wrapBox.width + 1 && frameBox.height <= wrapBox.height + 1,
            `1080x2400 ${vp.width}x${vp.height}: frame ${JSON.stringify(frameBox)} overflows wrap ${JSON.stringify(wrapBox)}`,
          );
          assert.ok(
            Math.abs((frameBox.width - 12) - canvasBox.width) <= 1.5 &&
              Math.abs((frameBox.height - 12) - canvasBox.height) <= 1.5,
            `1080x2400 ${vp.width}x${vp.height}: canvas ${JSON.stringify(canvasBox)} must fill frame inner box ${JSON.stringify(frameBox)}`,
          );
          const videoAspect = 1080 / 2400;
          const canvasAspect = canvasBox.width / canvasBox.height;
          const fittedW = videoAspect > canvasAspect ? canvasBox.width : canvasBox.height * videoAspect;
          const fittedH = videoAspect > canvasAspect ? canvasBox.width / videoAspect : canvasBox.height;
          assert.ok(
            Math.abs(canvasBox.width - fittedW) <= 2 && Math.abs(canvasBox.height - fittedH) <= 2,
            `1080x2400 ${vp.width}x${vp.height}: picture (${fittedW.toFixed(1)}x${fittedH.toFixed(1)}) must fill canvas (${canvasBox.width.toFixed(1)}x${canvasBox.height.toFixed(1)}) within 2px`,
          );
        }
      },
    );
  } finally {
    await srv.close();
  }
});

test("idea-3664 & idea-3681 UX: 1085x520 stuck layout, picture scroll isolation, long branch header stability, 44px at 601, and auto-scroll heading", { skip, timeout: 120_000 }, async (t) => {
  const LONG_BRANCH = "feature/very-long-phone-pane-branch-name-that-keeps-going-and-going-3664";
  const srv = await startFakePhoneServer();

  const openPhoneFromHome = async (page) => {
    await page.getByTestId("shell-v2-build-timeline").waitFor();
    const phoneTab = page.locator("#station-tab-phone");
    if (!(await phoneTab.isVisible())) {
      const stationsSum = page.locator(".shell-v2-cockpit-stations > summary");
      if (await stationsSum.isVisible()) await stationsSum.click();
    }
    if (!(await phoneTab.isVisible())) {
      const more = page.locator("summary.shell-v2-station-more-summary");
      if (await more.isVisible()) await more.click();
    }
    await phoneTab.waitFor({ state: "visible" });
    await phoneTab.click();
    const pane = page.getByTestId("phone-pane");
    await pane.waitFor();
    return pane;
  };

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
        // ---- 1. 1085x520 stuck state: whole title, dock covers nothing, Reset stream visible or scroll cue ----
        {
          const { page, context } = await openPage({
            url: `${baseUrl}/?team=vibesquad&focus=1`,
            contextOptions: { viewport: { width: 1085, height: 520 }, colorScheme: "dark", reducedMotion: "reduce" },
            initScript: SHELL_INIT,
            routeHandlers: [
              ...SHELL_ROUTES,
              ["**/__vibesquad/device/*/session", (r) => r.fulfill({ status: 503, json: { code: "TEARDOWN_FAILED", error: "The previous phone stream did not finish closing." } })],
            ],
            defaultTimeout: 10_000,
          });
          await context.addCookies([
            { name: LOCAL_COOKIE, value: srv.cookieValue, url: baseUrl, httpOnly: true, sameSite: "Strict" },
          ]);
          const pane = await openPhoneFromHome(page);
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "stuck",
            null,
            { timeout: 10_000 },
          );
          await page.waitForTimeout(100);

          const stuckBox = await page.evaluate(() => {
            const r = (sel) => {
              const el = document.querySelector(sel);
              if (!el) return null;
              const b = el.getBoundingClientRect();
              return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, w: b.width, h: b.height };
            };
            const ov = document.querySelector('[data-testid="phone-state-overlay"]');
            return {
              center: r(".shell-v2-cockpit-center"),
              dock: r(".shell-v2-right-stack"),
              body: r(".pp-body"),
              stage: r('[data-testid="phone-stage"]'),
              overlay: r('[data-testid="phone-state-overlay"]'),
              overlayOverflow: ov ? ov.scrollHeight - ov.clientHeight : 0,
              title: r(".pp-overlay-title"),
              resetBtn: r('[data-testid="phone-reset-btn"]'),
              cue: r('[data-testid="phone-overlay-scroll-cue"]'),
            };
          });
          assert.ok(stuckBox.center && stuckBox.title && stuckBox.resetBtn && stuckBox.stage && stuckBox.body);
          assert.ok(
            stuckBox.stage.bottom <= stuckBox.body.bottom + 1,
            `1085x520: stage must fit inside .pp-body without clipping: ${JSON.stringify(stuckBox)}`,
          );
          assert.ok(
            stuckBox.title.top >= stuckBox.center.top - 1 && stuckBox.title.bottom <= stuckBox.center.bottom + 1,
            `1085x520: stuck title must be whole and unclipped above dock: ${JSON.stringify(stuckBox)}`,
          );
          if (stuckBox.dock) {
            assert.ok(
              stuckBox.title.bottom <= stuckBox.dock.top + 1,
              `1085x520: shell dock must not overlap stuck title: ${JSON.stringify(stuckBox)}`,
            );
          }
          const resetVisibleAboveDock =
            stuckBox.resetBtn.bottom <= stuckBox.center.bottom + 1 &&
            (!stuckBox.dock || stuckBox.resetBtn.bottom <= stuckBox.dock.top + 1);
          assert.ok(
            resetVisibleAboveDock || stuckBox.cue !== null,
            `1085x520: Reset stream must be visible above dock or signalled by overlay scroll cue: ${JSON.stringify(stuckBox)}`,
          );
          if (stuckBox.resetBtn) {
            assert.equal(resetVisibleAboveDock, true, `1085x520: expected Reset stream visible above dock: ${JSON.stringify(stuckBox)}`);
          }

          // When overlay genuinely overflows on an ultra-short window, scroll cue appears and hides at scroll end.
          await page.setViewportSize({ width: 601, height: 320 });
          await page.waitForTimeout(100);
          const overflowCheck = await page.evaluate(() => {
            const ov = document.querySelector('[data-testid="phone-state-overlay"]');
            if (!ov) return null;
            return { sh: ov.scrollHeight, ch: ov.clientHeight, hasCue: !!document.querySelector('[data-testid="phone-overlay-scroll-cue"]') };
          });
          if (overflowCheck && overflowCheck.sh - overflowCheck.ch > 4) {
            assert.equal(overflowCheck.hasCue, true, `overflowing overlay must show scroll cue: ${JSON.stringify(overflowCheck)}`);
            await page.evaluate(() => {
              const ov = document.querySelector('[data-testid="phone-state-overlay"]');
              if (ov) ov.scrollTop = ov.scrollHeight;
            });
            await page.waitForTimeout(80);
            assert.equal(await pane.getByTestId("phone-overlay-scroll-cue").count(), 0, "overlay scroll cue must disappear at scroll end");
          }

          await context.close();
        }

        // ---- 2. Header stability (1085/1440), busy text wrapping, 44px height (601), picture scroll isolation, auto-scroll heading ----
        {
          let deployPhase = "none"; // "none" | "building" | "done"
          let jobSeq = 1;
          const makeJob = (phase) => ({
            jobId: `dep_ux3664job${jobSeq}`,
            deviceId: "dev_fakeemulator01",
            ref: LONG_BRANCH,
            sha: "abcdef1234567890abcdef1234567890abcdef12",
            phase,
            reusedApk: false,
            startedAt: new Date(Date.now() - 10_000).toISOString(),
            updatedAt: new Date().toISOString(),
            finishedAt: phase === "done" || phase === "failed" ? new Date().toISOString() : null,
            code: phase === "failed" ? "BUILD_FAILED" : null,
            error: phase === "failed" ? "Gradle exited with code 1." : null,
          });

          const { page, context } = await openPage({
            url: `${baseUrl}/?team=vibesquad&focus=1`,
            contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark", reducedMotion: "reduce" },
            initScript: SHELL_INIT,
            routeHandlers: [
              ...SHELL_ROUTES,
              ["**/__vibesquad/device/deploy/refs", (r) => r.fulfill({ json: { ok: true, app: "VibeSquad", repo: "VibeSquad", options: [{ ref: LONG_BRANCH, title: "Long branch", landed: false }] } })],
              ["**/__vibesquad/device/*/deploy", (r) => {
                if (r.request().method() === "POST") {
                  jobSeq++;
                  deployPhase = "building";
                  return r.fulfill({ status: 202, json: { job: makeJob("building") } });
                }
                if (deployPhase === "none") return r.fulfill({ json: { ok: true, busy: false, otherServer: false, job: null } });
                return r.fulfill({ json: { ok: true, busy: deployPhase === "building", otherServer: false, job: makeJob(deployPhase) } });
              }],
              [/\/__vibesquad\/device\/[^/]+\/deploy\/dep_ux3664job\d+$/, (r) => {
                return r.fulfill({ json: { ok: true, job: makeJob(deployPhase === "none" ? "building" : deployPhase) } });
              }],
            ],
            defaultTimeout: 10_000,
          });
          await context.addCookies([
            { name: LOCAL_COOKIE, value: srv.cookieValue, url: baseUrl, httpOnly: true, sameSite: "Strict" },
          ]);

          const pane = await openPhoneFromHome(page);
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live",
            null,
            { timeout: 10_000 },
          );
          await page.waitForTimeout(100);

          const measureBar = () =>
            page.evaluate(() => {
              const r = (sel) => {
                const el = document.querySelector(sel);
                if (!el) return null;
                const b = el.getBoundingClientRect();
                return { x: b.x, w: b.width, h: b.height };
              };
              const topBtn = document.querySelector('[data-testid="phone-deploy-top-status"]');
              const topText = document.querySelector(".pp-deploy-top-text");
              return {
                select: r('[data-testid="phone-device-select"]'),
                pill: r('[data-testid="phone-status-pill"]'),
                fake: r('[data-testid="phone-fake-badge"]'),
                disconnect: r('[data-testid="phone-disconnect-btn"]'),
                refresh: r('[data-testid="phone-refresh-btn"]'),
                topBtn: r('[data-testid="phone-deploy-top-status"]'),
                topTitle: topBtn?.getAttribute("title") || "",
                topAria: topBtn?.getAttribute("aria-label") || "",
                topTextScroll: topText ? topText.scrollWidth : 0,
                topTextClient: topText ? topText.clientWidth : 0,
                topTextOverflow: topText ? getComputedStyle(topText).textOverflow : "",
              };
            });

          const base1440 = await measureBar();
          await page.setViewportSize({ width: 1085, height: 800 });
          await page.waitForTimeout(100);
          const base1085 = await measureBar();

          // Start a build with the long branch name.
          await page.setViewportSize({ width: 1440, height: 900 });
          await page.waitForTimeout(80);
          await pane.getByTestId("phone-deploy-branch-input").fill(LONG_BRANCH);
          await pane.getByTestId("phone-deploy-start-btn").click();
          await pane.getByTestId("phone-deploy-top-status").waitFor();
          await page.waitForTimeout(120);

          for (const [label, vp, base] of [
            ["1440", { width: 1440, height: 900 }, base1440],
            ["1085", { width: 1085, height: 800 }, base1085],
          ]) {
            await page.setViewportSize(vp);
            await page.waitForTimeout(100);
            const cur = await measureBar();
            for (const key of ["select", "pill", "fake", "disconnect", "refresh"]) {
              assert.ok(base[key] && cur[key], `${label}: missing bar item ${key}`);
              assert.ok(
                Math.abs(cur[key].x - base[key].x) <= 0.5 && Math.abs(cur[key].w - base[key].w) <= 0.5,
                `${label}: header neighbour ${key} moved: ${JSON.stringify(cur[key])} vs ${JSON.stringify(base[key])}`,
              );
            }
            assert.ok(cur.topTextScroll > cur.topTextClient, `${label}: long branch header text should truncate`);
            assert.equal(cur.topTextOverflow, "ellipsis", `${label}: header text must truncate with ellipsis`);
            assert.ok(cur.topTitle.includes(LONG_BRANCH), `${label}: title must carry full branch name`);
            assert.ok(cur.topAria.includes(LONG_BRANCH), `${label}: aria-label must carry full branch name`);
          }

          // Check busy text wrapping / no un-ellipsised mid-word overflow inside deploy box.
          const busyWrap = await page.evaluate(() => {
            const box = document.querySelector('[data-testid="phone-deploy-progress"]');
            const status = document.querySelector('[data-testid="phone-deploy-status"]');
            const branch = document.querySelector('[data-testid="phone-deploy-job-branch"]');
            return {
              boxOverflow: box ? box.scrollWidth > box.clientWidth + 1 : true,
              statusWrap: status ? getComputedStyle(status).overflowWrap : "",
              branchOverflow: branch ? getComputedStyle(branch).textOverflow : "",
              branchTitle: branch?.getAttribute("title") || "",
            };
          });
          assert.equal(busyWrap.boxOverflow, false, `busy progress box must not overflow horizontally: ${JSON.stringify(busyWrap)}`);
          assert.equal(busyWrap.statusWrap, "anywhere", `busy status text must wrap cleanly: ${JSON.stringify(busyWrap)}`);
          assert.equal(busyWrap.branchOverflow, "ellipsis", `branch meta line must truncate with ellipsis: ${JSON.stringify(busyWrap)}`);
          assert.equal(busyWrap.branchTitle, LONG_BRANCH);

          // 4. At 601px wide, deploy card buttons, header controls, device picker, and hardware keys are >= 44px high.
          await page.setViewportSize({ width: 601, height: 844 });
          await page.waitForTimeout(120);
          const heights601 = await page.evaluate(() => {
            const topBtn = document.querySelector('[data-testid="phone-deploy-top-status"]');
            const select = document.querySelector('[data-testid="phone-device-select"]');
            const disconnect = document.querySelector('[data-testid="phone-disconnect-btn"]');
            const refresh = document.querySelector('[data-testid="phone-refresh-btn"]');
            const hwBtns = Array.from(document.querySelectorAll(".pp-hw-grid button")).map((b) => ({
              id: b.getAttribute("data-testid"),
              h: b.getBoundingClientRect().height,
            }));
            const cardBtns = Array.from(document.querySelectorAll('[data-testid="phone-deploy-card"] button')).map((b) => ({
              id: b.getAttribute("data-testid"),
              h: b.getBoundingClientRect().height,
            }));
            return {
              topH: topBtn ? topBtn.getBoundingClientRect().height : 0,
              selectH: select ? select.getBoundingClientRect().height : 0,
              disconnectH: disconnect ? disconnect.getBoundingClientRect().height : 0,
              refreshH: refresh ? refresh.getBoundingClientRect().height : 0,
              hwBtns,
              cardBtns,
            };
          });
          assert.ok(heights601.topH >= 44, `601px: header status button must be >= 44px tall, got ${heights601.topH}`);
          assert.ok(heights601.selectH >= 44, `601px: device picker must be >= 44px tall, got ${heights601.selectH}`);
          assert.ok(heights601.disconnectH >= 44, `601px: Disconnect must be >= 44px tall, got ${heights601.disconnectH}`);
          assert.ok(heights601.refreshH >= 44, `601px: Refresh must be >= 44px tall, got ${heights601.refreshH}`);
          assert.equal(heights601.hwBtns.length, 4, `601px: expected 4 hardware keys, got ${heights601.hwBtns.length}`);
          for (const btn of heights601.hwBtns) {
            assert.ok(btn.h >= 44, `601px: hardware key ${btn.id} must be >= 44px tall, got ${btn.h}`);
          }
          for (const btn of heights601.cardBtns) {
            assert.ok(btn.h >= 44, `601px: deploy card button ${btn.id} must be >= 44px tall, got ${btn.h}`);
          }

          // 5a. When heading + progress both fit (601x1050 and 1085x800), auto-scroll keeps card heading AND progress box in view.
          for (const [label, vp, scrollerSel] of [
            ["1085x800", { width: 1085, height: 800 }, '[data-testid="phone-panel"]'],
            ["601x1050", { width: 601, height: 1050 }, ".pp-body"],
          ]) {
            await page.setViewportSize(vp);
            await page.waitForTimeout(100);
            await page.evaluate((sel) => {
              const sc = document.querySelector(sel);
              if (sc) sc.scrollTop = sc.scrollHeight;
            }, scrollerSel);
            await pane.getByTestId("phone-deploy-top-status").click();
            await page.waitForTimeout(200);
            const both = await page.evaluate((sel) => {
              const sc = document.querySelector(sel);
              const head = document.querySelector('[data-testid="phone-deploy-card"] .pp-card-head');
              const prog = document.querySelector('[data-testid="phone-deploy-progress"]');
              const cancel = document.querySelector('[data-testid="phone-deploy-cancel-btn"]');
              if (!sc || !head || !prog || !cancel) return null;
              const sr = sc.getBoundingClientRect();
              const hr = head.getBoundingClientRect();
              const pr = prog.getBoundingClientRect();
              const cr = cancel.getBoundingClientRect();
              return {
                scTop: sr.top, scBottom: sr.bottom,
                headTop: hr.top, headBottom: hr.bottom,
                progTop: pr.top, progBottom: pr.bottom,
                cancelBottom: cr.bottom,
              };
            }, scrollerSel);
            assert.ok(both, `${label}: expected scroller, head, progress, cancel`);
            assert.ok(
              both.headTop >= both.scTop - 1 &&
                both.progBottom <= both.scBottom + 1 &&
                both.cancelBottom <= both.scBottom + 1,
              `${label}: auto-scroll must keep card heading and progress Cancel visible: ${JSON.stringify(both)}`,
            );
          }

          // 5b. On short windows where heading + progress cannot both fit (601x844 and 1085x460), progress and Cancel win.
          for (const [label, vp, scrollerSel] of [
            ["601x844", { width: 601, height: 844 }, ".pp-body"],
            ["1085x460", { width: 1085, height: 460 }, '[data-testid="phone-panel"]'],
          ]) {
            await page.setViewportSize(vp);
            await page.waitForTimeout(100);
            await page.evaluate((sel) => {
              const sc = document.querySelector(sel);
              if (sc) sc.scrollTop = 0;
            }, scrollerSel);
            await pane.getByTestId("phone-deploy-top-status").click();
            await page.waitForTimeout(200);
            const shortWinCheck = await page.evaluate((sel) => {
              const sc = document.querySelector(sel);
              const cancel = document.querySelector('[data-testid="phone-deploy-cancel-btn"]');
              if (!sc || !cancel) return null;
              const sr = sc.getBoundingClientRect();
              const cr = cancel.getBoundingClientRect();
              return { scTop: sr.top, scBottom: sr.bottom, cancelTop: cr.top, cancelBottom: cr.bottom };
            }, scrollerSel);
            assert.ok(shortWinCheck, `${label}: expected scroller and cancel`);
            assert.ok(
              shortWinCheck.cancelTop >= shortWinCheck.scTop - 1 && shortWinCheck.cancelBottom <= shortWinCheck.scBottom + 1,
              `${label}: Cancel button must win when heading + progress cannot both fit: ${JSON.stringify(shortWinCheck)}`,
            );
          }

          // 2. Wheel & touch starting on phone picture must NOT suppress auto-scroll to result at 601x844.
          // Reset .pp-body scrollTop to 0 BEFORE starting the build (so start resets userScrolledSinceStartRef=false),
          // start build at 1440x900 (so start auto-scroll runs on .pp-panel, not .pp-body),
          // switch to 601x844 (body.scrollTop=0, card below fold), wheel+touch on canvas, then finish -> done MUST scroll into view.
          deployPhase = "done";
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
            null,
            { timeout: 10_000 },
          );
          await page.setViewportSize({ width: 601, height: 844 });
          await page.waitForTimeout(80);
          await page.evaluate(() => {
            const body = document.querySelector(".pp-body");
            if (body) body.scrollTop = 0;
          });
          await page.setViewportSize({ width: 1440, height: 900 });
          await page.waitForTimeout(100);
          await pane.getByTestId("phone-deploy-start-btn").click();
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "building",
            null,
            { timeout: 10_000 },
          );
          await page.waitForTimeout(150); // Let start auto-scroll finish on 1440x900's .pp-panel
          await page.setViewportSize({ width: 601, height: 844 });
          await page.waitForTimeout(250);
          assert.equal(
            await page.evaluate(() => document.querySelector(".pp-body")?.scrollTop ?? -1),
            0,
            "precondition: .pp-body must start at scrollTop 0 so done starts below the fold",
          );
          // Dispatch wheel + touchstart + touchmove + touchend on phone canvas (prevented / non-scrolling).
          await page.evaluate(() => {
            const canvas = document.querySelector('[data-testid="phone-canvas"]');
            if (!canvas) return;
            canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }));
            canvas.dispatchEvent(new Event("touchstart", { bubbles: true }));
            canvas.dispatchEvent(new Event("touchmove", { bubbles: true }));
            canvas.dispatchEvent(new Event("touchend", { bubbles: true }));
          });
          // Now finish the build — auto-scroll MUST bring done box into view!
          deployPhase = "done";
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
            null,
            { timeout: 10_000 },
          );
          await page.waitForTimeout(250);
          const doneAfterPicWheel = await page.evaluate(() => {
            const body = document.querySelector(".pp-body");
            const done = document.querySelector('[data-testid="phone-deploy-done"]');
            if (!body || !done) return null;
            const br = body.getBoundingClientRect();
            const dr = done.getBoundingClientRect();
            return { bodyTop: br.top, bodyBottom: br.bottom, doneTop: dr.top, doneBottom: dr.bottom, scrollTop: body.scrollTop };
          });
          assert.ok(doneAfterPicWheel);
          assert.ok(
            doneAfterPicWheel.scrollTop > 0 &&
              doneAfterPicWheel.doneTop >= doneAfterPicWheel.bodyTop - 1 &&
              doneAfterPicWheel.doneBottom <= doneAfterPicWheel.bodyBottom + 1,
            `wheel/touch on phone picture must not suppress result auto-scroll: ${JSON.stringify(doneAfterPicWheel)}`,
          );

          // Real scroll on .pp-body while a build is running MUST still suppress auto-scroll to done.
          await page.setViewportSize({ width: 601, height: 844 });
          await page.waitForTimeout(80);
          await page.evaluate(() => {
            const body = document.querySelector(".pp-body");
            if (body) body.scrollTop = 0;
          });
          await page.setViewportSize({ width: 1440, height: 900 });
          await page.waitForTimeout(100);
          await pane.getByTestId("phone-deploy-start-btn").click();
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "building",
            null,
            { timeout: 10_000 },
          );
          await page.waitForTimeout(150);
          await page.setViewportSize({ width: 601, height: 844 });
          await page.waitForTimeout(250);
          await page.evaluate(() => {
            const body = document.querySelector(".pp-body");
            if (!body) return;
            body.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }));
          });
          deployPhase = "done";
          await page.waitForFunction(
            () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "done",
            null,
            { timeout: 10_000 },
          );
          await page.waitForTimeout(250);
          const scrollAfterRealScroll = await page.evaluate(() => document.querySelector(".pp-body")?.scrollTop ?? -1);
          assert.equal(scrollAfterRealScroll, 0, "real panel/body scroll during build must still suppress auto-scroll on done");

          // 6. At 601x844, after done and after failed, card heading must be below .pp-bar bottom edge
          // and the result box must be inside the visible area below the heading.
          for (const [endPhase, resultSel] of [
            ["done", '[data-testid="phone-deploy-done"]'],
            ["failed", '[data-testid="phone-deploy-error"]'],
          ]) {
            await page.setViewportSize({ width: 601, height: 844 });
            await page.waitForTimeout(80);
            await page.evaluate(() => {
              const body = document.querySelector(".pp-body");
              if (body) body.scrollTop = 0;
            });
            await pane.getByTestId("phone-deploy-start-btn").click();
            await page.waitForFunction(
              () => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === "building",
              null,
              { timeout: 10_000 },
            );
            await page.waitForTimeout(200);
            deployPhase = endPhase;
            await page.waitForFunction(
              (expected) => document.querySelector('[data-testid="phone-deploy-card"]')?.getAttribute("data-deploy-state") === expected,
              endPhase,
              { timeout: 10_000 },
            );
            await page.waitForTimeout(250);
            const check = await page.evaluate((sel) => {
              const bar = document.querySelector(".pp-bar");
              const body = document.querySelector(".pp-body");
              const head = document.querySelector('[data-testid="phone-deploy-card"] .pp-card-head');
              const res = document.querySelector(sel);
              if (!bar || !body || !head || !res) return null;
              const br = bar.getBoundingClientRect();
              const sr = body.getBoundingClientRect();
              const hr = head.getBoundingClientRect();
              const rr = res.getBoundingClientRect();
              return {
                barBottom: br.bottom,
                bodyTop: sr.top,
                bodyBottom: sr.bottom,
                headTop: hr.top,
                headBottom: hr.bottom,
                resTop: rr.top,
                resBottom: rr.bottom,
              };
            }, resultSel);
            assert.ok(check, `601x844 ${endPhase}: expected bar, body, heading, and result`);
            assert.ok(
              check.headTop >= check.barBottom - 1 && check.headBottom <= check.bodyBottom + 1,
              `601x844 ${endPhase}: card heading must sit below .pp-bar bottom edge: ${JSON.stringify(check)}`,
            );
            assert.ok(
              check.resTop >= check.headBottom - 1 && check.resBottom <= check.bodyBottom + 1,
              `601x844 ${endPhase}: result must sit inside visible area below heading: ${JSON.stringify(check)}`,
            );
          }

          await context.close();
        }
      },
    );
  } finally {
    await srv.close();
  }
});
