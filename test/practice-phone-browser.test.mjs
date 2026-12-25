// Browser E2E for practice phone start/stop in PhonePane (@and).
// Serves dist/ with fake device host only (no mediapp, no real adb/emulator).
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

async function measureContrast(locator) {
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
    return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
  });
}

function startPhoneServer({ host, env = { VS_DEVICE_FAKE: "1" } } = {}) {
  const prevHome = process.env.VIBESQUAD_HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "vs-practice-ui-home-"));
  process.env.VIBESQUAD_HOME = tmpHome;
  resetLocalTokenForTest();
  const localToken = getLocalToken();
  const cookieValue = createHash("sha256").update(`vs_local-cookie:${localToken}`).digest("hex");
  const routes = createDeviceRoutes({ getHost: () => host, env, pingMs: 0 });
  const distDir = path.join(REPO_ROOT, "dist");
  const server = createServer((req, res) => {
    const rawUrl = req.url || "/";
    const pathname = rawUrl.split("?")[0];
    if (routes.handleHttp(req, res)) return;
    if (pathname.startsWith("/__vibesquad/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, teams: [], agents: [], lanes: [], entries: [] }));
      return;
    }
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    let filePath = path.join(distDir, rel);
    if (!filePath.startsWith(distDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(distDir, "index.html");
    }
    res.writeHead(200, { "content-type": MIME[path.extname(filePath)] || "application/octet-stream" });
    fs.createReadStream(filePath).pipe(res);
  });
  server.on("upgrade", routes.upgradeListener);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        cookieValue,
        close: async () => {
          await routes.closeAll();
          server.closeAllConnections?.();
          await new Promise((r) => server.close(r));
          fs.rmSync(tmpHome, { recursive: true, force: true });
          if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
          else process.env.VIBESQUAD_HOME = prevHome;
        },
      });
    });
  });
}

async function openPhonePane(openPage, srv, viewport) {
  const { page, context } = await openPage({
    url: `${srv.baseUrl}/?team=vibesquad&focus=1`,
    contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
    initScript: SHELL_INIT,
    routeHandlers: SHELL_ROUTES,
    defaultTimeout: 10_000,
  });
  await context.addCookies([
    { name: LOCAL_COOKIE, value: srv.cookieValue, url: srv.baseUrl, httpOnly: true, sameSite: "Strict" },
  ]);
  await page.getByTestId("shell-v2-build-timeline").waitFor();
  const phoneTab = page.locator("#station-tab-phone");
  if (!(await phoneTab.isVisible())) {
    const more = page.locator("summary.shell-v2-station-more-summary");
    await more.waitFor({ state: "visible" });
    await more.click();
  }
  await phoneTab.waitFor({ state: "visible" });
  await phoneTab.click();
  const pane = page.getByTestId("phone-pane");
  await pane.waitFor({ state: "visible" });
  if (viewport && (viewport.width !== 1440 || viewport.height !== 900)) {
    await page.setViewportSize(viewport);
  }
  return { page, pane, context };
}

test("browser flow: start practice phone, elapsed starting status, ready without reload, failed stop retry, confirmed stop, and 601x844 targets/contrast", { skip, timeout: 90_000 }, async (t) => {
  const host = createFakeDeviceHost({ devices: [], delays: { boot: 1400 } });
  const srv = await startPhoneServer({ host });
  try {
    await withBrowserSession(
      { signal: t.signal, workTimeoutMs: 80_000, chromium: pw.chromium, exe, serve: async () => ({ baseUrl: srv.baseUrl, close: async () => {} }) },
      async ({ openPage }) => {
        const { page, pane } = await openPhonePane(openPage, srv, { width: 601, height: 844 });

        // No phone online: Start practice phone visible, >= 44px at 601x844, plain wording, >=4.5:1 contrast.
        const startBtn = pane.getByTestId("phone-practice-start-btn");
        try {
          await startBtn.waitFor({ state: "visible", timeout: 4000 });
        } catch (err) {
          const diag = await page.evaluate(() => ({
            phase: document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase"),
            overlay: document.querySelector('[data-testid="phone-state-overlay"]')?.textContent,
            banner: document.querySelector('[data-testid="phone-error-banner"]')?.textContent,
          }));
          throw new Error(`Start button missing: ${JSON.stringify(diag)} :: ${err.message}`);
        }
        const startText = await pane.getByTestId("phone-state-overlay").innerText();
        assert.doesNotMatch(startText, /\bAVD\b|emulator serial/i);
        const startBox = await startBtn.boundingBox();
        assert.ok(startBox && startBox.height >= 44, `601x844 Start button height ${startBox?.height} < 44`);
        for (const theme of ["dark", "light"]) {
          await page.evaluate((th) => document.documentElement.setAttribute("data-theme", th), theme);
          const ratio = await measureContrast(startBtn);
          assert.ok(ratio >= 4.5, `${theme} Start button contrast ${ratio.toFixed(2)} < 4.5`);
        }
        await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));

        // Click Start -> starting status with elapsed time, Stop unavailable.
        await startBtn.click();
        await page.waitForFunction(() => {
          const el = document.querySelector('[data-testid="phone-overlay-msg"]');
          return el && /Starting practice phone/i.test(el.textContent || "");
        }, null, { timeout: 5000 });
        const startingText = await pane.getByTestId("phone-overlay-msg").innerText();
        assert.match(startingText, /\(\d+s\)/);
        assert.match(startingText, /Stop isn't available while (the practice phone is|it's) starting/i);
        assert.equal(await pane.getByTestId("phone-practice-stop-btn").count(), 0);

        // Without reloading, phone becomes live and Stop card appears.
        await page.waitForFunction(() => {
          const el = document.querySelector('[data-testid="phone-pane"]');
          return el?.getAttribute("data-phase") === "live";
        }, null, { timeout: 12_000 });
        const stopBtn = pane.getByTestId("phone-practice-stop-btn");
        await stopBtn.waitFor({ state: "visible", timeout: 5000 });
        const stopBox = await stopBtn.boundingBox();
        assert.ok(stopBox && stopBox.height >= 44, `601x844 Stop button height ${stopBox?.height} < 44`);
        for (const theme of ["dark", "light"]) {
          await page.evaluate((th) => document.documentElement.setAttribute("data-theme", th), theme);
          const ratio = await measureContrast(stopBtn);
          assert.ok(ratio >= 4.5, `${theme} Stop button contrast ${ratio.toFixed(2)} < 4.5`);
        }
        await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));

        // Unconfirmed stop stays retryable and never shows "stopped".
        host.practice.stopFail = 1;
        await stopBtn.click();
        await page.waitForFunction(() => {
          const err = document.querySelector('[data-testid="phone-practice-error"], [data-testid="phone-overlay-msg"]');
          return err && /couldn't be confirmed stopped/i.test(err.textContent || "");
        }, null, { timeout: 8000 });
        assert.ok(await pane.getByTestId("phone-practice-stop-btn").isVisible(), "retry Stop stays visible");

        // Retry Stop -> confirmed stopped -> back to no_device with Start button.
        await pane.getByTestId("phone-practice-stop-btn").click();
        await pane.getByTestId("phone-practice-start-btn").waitFor({ state: "visible", timeout: 10_000 });
        const afterStopText = await pane.getByTestId("phone-overlay-msg").innerText();
        assert.match(afterStopText, /Practice phone stopped/i);
        assert.equal(host.ownedEmulators.size, 0);
      },
    );
  } finally {
    await srv.close();
  }
});

test("browser: ssh host without practice setting shows plain message with no Start button; owner phone shows no Stop button", { skip, timeout: 90_000 }, async (t) => {
  const sshHost = createFakeDeviceHost({ devices: [] });
  const srvSsh = await startPhoneServer({ host: sshHost, env: { VS_DEVICE_HOST: "ssh:mediapp" } });
  try {
    await withBrowserSession(
      { signal: t.signal, workTimeoutMs: 80_000, chromium: pw.chromium, exe, serve: async () => ({ baseUrl: srvSsh.baseUrl, close: async () => {} }) },
      async ({ openPage }) => {
        const { pane: pane1, page: page1 } = await openPhonePane(openPage, srvSsh, { width: 1085, height: 720 });
        await page1.waitForFunction(() => {
          const el = document.querySelector('[data-testid="phone-overlay-msg"]');
          return el && /isn't set up/i.test(el.textContent || "");
        }, null, { timeout: 10_000 });
        const msg = await pane1.getByTestId("phone-overlay-msg").innerText();
        assert.doesNotMatch(msg, /mediapp|\bAVD\b|serial/i);
        assert.equal(await pane1.getByTestId("phone-practice-start-btn").count(), 0);
      },
    );
  } finally {
    await srvSsh.close();
  }

  const ownerHost = createFakeDeviceHost({
    devices: [{ id: "dev_owneremu001", serial: "dev_owneremu001", state: "device", kind: "emulator" }],
  });
  const srvOwner = await startPhoneServer({ host: ownerHost });
  try {
    await withBrowserSession(
      { signal: t.signal, workTimeoutMs: 80_000, chromium: pw.chromium, exe, serve: async () => ({ baseUrl: srvOwner.baseUrl, close: async () => {} }) },
      async ({ openPage }) => {
        const { pane: pane2, page: page2 } = await openPhonePane(openPage, srvOwner, { width: 1085, height: 720 });
        await page2.waitForFunction(() => {
          const el = document.querySelector('[data-testid="phone-pane"]');
          return el?.getAttribute("data-phase") === "live";
        }, null, { timeout: 10_000 });
        assert.equal(await pane2.getByTestId("phone-practice-card").count(), 0);
        assert.equal(await pane2.getByTestId("phone-practice-stop-btn").count(), 0);
      },
    );
  } finally {
    await srvOwner.close();
  }
});
