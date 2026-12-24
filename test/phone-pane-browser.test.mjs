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

function startFakePhoneServer() {
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevFake = process.env.VS_DEVICE_FAKE;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "vs-phone-p4-home-"));
  process.env.VIBESQUAD_HOME = tmpHome;
  process.env.VS_DEVICE_FAKE = "1";
  resetLocalTokenForTest();
  const localToken = getLocalToken();
  const cookieValue = createHash("sha256").update(`vs_local-cookie:${localToken}`).digest("hex");

  const fakeHost = createFakeDeviceHost({
    width: 144,
    height: 256,
    fps: 10,
    name: "VS Fake Phone",
    leaseRetryMs: [5, 10],
  });
  const deviceRoutes = createDeviceRoutes({ getHost: () => fakeHost });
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
        fakeHost,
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

        // Plainly labeled as a test screen
        assert.equal(await pane.getByTestId("phone-fake-badge").innerText(), "Test screen");
        assert.equal(await pane.getByTestId("phone-stage-fake-label").innerText(), "Test screen");
        assert.equal(await pane.getByTestId("phone-resolution").innerText(), "144×256");
        assert.equal(await pane.getByTestId("phone-controller-label").innerText(), "You have control");

        // Wait for WebCodecs VideoDecoder to decode and paint real frames from the fake H.264 stream
        await page.waitForFunction(
          () => Number(document.querySelector('[data-testid="phone-frame-count"]')?.textContent || "0") >= 2,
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

        // Desktop live screenshot
        if (shotDir) {
          fs.mkdirSync(shotDir, { recursive: true });
          await page.screenshot({ path: path.join(shotDir, "phone-pane-desktop-1440x900.png"), animations: "disabled" });
        }

        // Touch click + drag on canvas
        const canvas = pane.getByTestId("phone-canvas");
        const box = await canvas.boundingBox();
        assert.ok(box && box.width > 50 && box.height > 50);
        await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.4);
        await page.mouse.up();

        // Screen keyboard capture + Escape exit
        await pane.getByTestId("phone-focus-bar").waitFor();
        await page.keyboard.press("a");
        await page.keyboard.press("Enter");
        await page.keyboard.press("Escape");
        await pane.getByTestId("phone-focus-bar").waitFor({ state: "detached" });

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

        // Verify control events arrived at the fake device host
        await page.waitForTimeout(100);
        assert.ok(srv.fakeHost.controlLog.some((m) => m.type === "touch" && m.action === 0), "touch down reached device");
        assert.ok(srv.fakeHost.controlLog.some((m) => m.type === "touch" && m.action === 1), "touch up reached device");
        assert.ok(srv.fakeHost.controlLog.some((m) => m.type === "text" && m.text === "a"), "direct keyboard char reached device");
        assert.ok(srv.fakeHost.controlLog.some((m) => m.type === "text" && m.text === "hello phone"), "IME text reached device");
        assert.ok(srv.fakeHost.controlLog.some((m) => m.type === "key" && m.keycode === 3), "Home key reached device");
        assert.ok(srv.fakeHost.controlLog.some((m) => m.type === "key" && m.keycode === 4), "Back key reached device");
        assert.ok(srv.fakeHost.controlLog.some((m) => m.type === "rotate"), "Rotate reached device");

        // Role release -> view_only -> claim -> live
        await pane.getByTestId("phone-release-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "view_only",
          null,
          { timeout: 5_000 },
        );
        assert.equal(await pane.getByTestId("phone-controller-label").innerText(), "No one has control");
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
        await pane.getByTestId("phone-connect-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "stuck",
          null,
          { timeout: 5_000 },
        );
        // Allow teardown to succeed and click Reset
        srv.fakeHost.fail.stop = 0;
        await pane.getByTestId("phone-reset-btn").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live",
          null,
          { timeout: 10_000 },
        );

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
          await pane.screenshot({ path: path.join(shotDir, "phone-pane-mobile-390x844.png"), animations: "disabled" });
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
