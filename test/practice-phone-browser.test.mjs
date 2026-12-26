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
        routes,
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
  const host = createFakeDeviceHost({ devices: [], delays: { boot: 2200, emuStop: 900 } });
  const srv = await startPhoneServer({ host });
  try {
    await withBrowserSession(
      { signal: t.signal, workTimeoutMs: 80_000, chromium: pw.chromium, exe, serve: async () => ({ baseUrl: srv.baseUrl, close: async () => {} }) },
      async ({ openPage }) => {
        const { page, pane } = await openPhonePane(openPage, srv, { width: 601, height: 844 });

        // No phone online: Start practice phone visible, >= 44px at 601x844, Minor 6 wording, >=4.5:1 contrast.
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
        assert.match(startText, /No phone is running\. Press Start practice phone \(takes a few minutes\), or plug in a phone\./);
        assert.doesNotMatch(startText, /\bAVD\b|emulator serial/i);
        const startBox = await startBtn.boundingBox();
        assert.ok(startBox && startBox.height >= 44, `601x844 Start button height ${startBox?.height} < 44`);
        for (const theme of ["dark", "light"]) {
          await page.evaluate((th) => document.documentElement.setAttribute("data-theme", th), theme);
          const ratio = await measureContrast(startBtn);
          assert.ok(ratio >= 4.5, `${theme} Start button contrast ${ratio.toFixed(2)} < 4.5`);
        }
        await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));

        // Major 1 & Minor 6: Click Start -> live text is static (no counter), counter is outside aria-live, no Check again, "Starting practice phone" said once.
        await startBtn.click();
        await page.waitForFunction(() => {
          const el = document.querySelector('[data-testid="phone-overlay-title"]');
          return el && /Starting practice phone/i.test(el.textContent || "");
        }, null, { timeout: 5000 });
        const overlayTitle = await pane.getByTestId("phone-overlay-title").innerText();
        const liveBefore = await pane.getByTestId("phone-overlay-live").innerText();
        const elapsedBefore = await pane.getByTestId("phone-practice-elapsed").innerText();
        assert.match(overlayTitle, /Starting practice phone/i);
        assert.doesNotMatch(liveBefore, /Starting practice phone/i, "Starting practice phone should be said once");
        assert.match(liveBefore, /few minutes/i);
        assert.doesNotMatch(liveBefore, /\(\d+s\)/, "seconds counter must NOT be inside aria-live region");
        assert.match(elapsedBefore, /\(\d+s\)/);
        const elapsedInLive = await page.evaluate(() => {
          const el = document.querySelector('[data-testid="phone-practice-elapsed"]');
          return Boolean(el?.closest('[aria-live="polite"], [aria-live="assertive"], [role="alert"]'));
        });
        assert.equal(elapsedInLive, false, "elapsed counter must sit outside aria-live");
        assert.equal(await pane.locator("button", { hasText: /Check again/i }).count(), 0, "no active Check again while starting");
        assert.equal(await pane.getByTestId("phone-practice-stop-btn").count(), 0);
        await page.waitForTimeout(1150);
        const liveAfter = await pane.getByTestId("phone-overlay-live").innerText();
        assert.equal(liveAfter, liveBefore, "aria-live text must stay static while elapsed counter ticks");

        // Without reloading, phone becomes live; Minor 4 & 6: single header Stop near Disconnect at 601x844, card says "Started by VibeSquad".
        await page.waitForFunction(() => {
          const el = document.querySelector('[data-testid="phone-pane"]');
          return el?.getAttribute("data-phase") === "live";
        }, null, { timeout: 12_000 });
        assert.equal(await pane.getByTestId("phone-practice-stop-btn").count(), 1, "must not show two competing Stop buttons");
        const stopBtn = pane.getByTestId("phone-practice-stop-btn");
        await stopBtn.waitFor({ state: "visible", timeout: 5000 });
        const inHeader = await page.evaluate(() => {
          const s = document.querySelector('[data-testid="phone-practice-stop-btn"]');
          const d = document.querySelector('[data-testid="phone-disconnect-btn"]');
          return Boolean(s && d && s.closest(".pp-bar-actions") && d.closest(".pp-bar-actions"));
        });
        assert.equal(inHeader, true, "Stop must sit near Disconnect in the header row");
        const cardText = await pane.getByTestId("phone-practice-card").innerText();
        assert.match(cardText, /Started by VibeSquad/);
        const stopBox = await stopBtn.boundingBox();
        const discBox = await pane.getByTestId("phone-disconnect-btn").boundingBox();
        assert.ok(stopBox && stopBox.height >= 44, `601x844 header Stop button height ${stopBox?.height} < 44`);
        assert.ok(stopBox && discBox && Math.abs(stopBox.y - discBox.y) < 10, "header Stop should sit on same row as Disconnect at 601x844");
        for (const theme of ["dark", "light"]) {
          await page.evaluate((th) => document.documentElement.setAttribute("data-theme", th), theme);
          const ratio = await measureContrast(stopBtn);
          assert.ok(ratio >= 4.5, `${theme} Stop button contrast ${ratio.toFixed(2)} < 4.5`);
        }
        await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));

        // Minor 7: Clicking Stop shows "Stopping… (Ns)" with non-live counter, and hides Connect.
        host.practice.stopFail = 1;
        await page.waitForTimeout(450); // past UX M4 auto-focus guard window
        await stopBtn.click();
        await page.waitForFunction(() => {
          const el = document.querySelector('[data-testid="phone-practice-elapsed"]');
          return el && /\(\d+s\)/.test(el.textContent || "");
        }, null, { timeout: 5000 });
        const stoppingLive = await pane.evaluate((root) => {
          const live = root.querySelector('[data-testid="phone-overlay-live"]');
          const meta = root.querySelector('[data-testid="phone-practice-card-meta"]');
          return (live?.textContent || "") + " " + (meta?.textContent || "");
        });
        assert.match(stoppingLive, /Stopping…/);
        const stoppingElapsedInLive = await page.evaluate(() => {
          const el = document.querySelector('[data-testid="phone-practice-elapsed"]');
          return Boolean(el?.closest('[aria-live="polite"], [aria-live="assertive"], [role="alert"]'));
        });
        assert.equal(stoppingElapsedInLive, false, "stopping counter must sit outside aria-live");
        assert.equal(await pane.getByTestId("phone-connect-btn").count(), 0, "Connect hidden while stopping");

        // Major 2 & Minor 8: Unconfirmed stop shows Stop in overlay, hides Connect, single Stop, announced ONCE.
        await page.waitForFunction(() => {
          const el = document.querySelector('[data-testid="phone-overlay-msg"]');
          return el && /couldn't be confirmed stopped/i.test(el.textContent || "");
        }, null, { timeout: 8000 });
        assert.equal(await pane.getByTestId("phone-connect-btn").count(), 0, "Connect must be hidden on stop_failed");
        assert.equal(await pane.getByTestId("phone-practice-stop-btn").count(), 1, "only one Stop button on stop_failed");
        const stopInOverlay = await page.evaluate(() => {
          const s = document.querySelector('[data-testid="phone-practice-stop-btn"]');
          return Boolean(s?.closest('[data-testid="phone-state-overlay"]'));
        });
        assert.equal(stopInOverlay, true, "Stop must appear in the overlay on stop_failed");
        const alertCount = await page.evaluate(() => {
          const els = [...document.querySelectorAll('[aria-live="polite"], [aria-live="assertive"], [role="alert"]')];
          return els.filter((el) => /couldn't be confirmed stopped/i.test(el.textContent || "")).length;
        });
        assert.equal(alertCount, 1, `stop_failed must be announced once only, saw ${alertCount} live/alert regions`);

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

test("browser: Major 3 self-exit fetches /practice after /list so first Refresh shows exited message and Stop", { skip, timeout: 90_000 }, async (t) => {
  const host = createFakeDeviceHost({ devices: [], delays: { boot: 200 } });
  const srv = await startPhoneServer({ host });
  try {
    await withBrowserSession(
      { signal: t.signal, workTimeoutMs: 80_000, chromium: pw.chromium, exe, serve: async () => ({ baseUrl: srv.baseUrl, close: async () => {} }) },
      async ({ openPage }) => {
        const { page, pane } = await openPhonePane(openPage, srv, { width: 1085, height: 720 });
        const reqOrder = [];
        page.on("request", (req) => {
          const u = req.url();
          if (u.includes("/__vibesquad/device/list")) reqOrder.push("list");
          else if (u.includes("/__vibesquad/device/practice") && req.method() === "GET") reqOrder.push("practice");
        });

        await pane.getByTestId("phone-practice-start-btn").click();
        await page.waitForFunction(() => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live", null, { timeout: 10_000 });

        // Simulate the emulator exiting on its own outside the pane: device disappears and active stream drops.
        const [emuId] = [...host.ownedEmulators];
        assert.ok(emuId);
        host.removeDevice(emuId);
        const sess = srv.routes.sessions.get(emuId);
        if (sess) await sess.end("STOPPED");
        await page.waitForFunction(() => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "ended", null, { timeout: 5000 });
        reqOrder.length = 0;

        // First Refresh must call /list BEFORE /practice and show the exited message + Stop immediately.
        await pane.getByTestId("phone-refresh-btn").click();
        await page.waitForFunction(() => {
          const el = document.querySelector('[data-testid="phone-overlay-live"]');
          return el && /went offline/i.test(el.textContent || "");
        }, null, { timeout: 5000 });
        const firstListIdx = reqOrder.indexOf("list");
        const firstPracticeIdx = reqOrder.indexOf("practice");
        assert.ok(firstListIdx !== -1 && firstPracticeIdx > firstListIdx, `expected /list before /practice, got ${JSON.stringify(reqOrder)}`);
        assert.equal(await pane.getByTestId("phone-practice-stop-btn").count(), 1);
      },
    );
  } finally {
    await srv.close();
  }
});

test("browser: ssh host without practice setting shows plain message with no Start button; owner phone shows no Stop button", { skip, timeout: 90_000 }, async (t) => {
  const sshHost = createFakeDeviceHost({ devices: [] });
  sshHost.kind = "ssh";
  const srvSsh = await startPhoneServer({ host: sshHost, env: { VS_DEVICE_HOST: "ssh:mediapp" } });
  try {
    await withBrowserSession(
      { signal: t.signal, workTimeoutMs: 80_000, chromium: pw.chromium, exe, serve: async () => ({ baseUrl: srvSsh.baseUrl, close: async () => {} }) },
      async ({ openPage }) => {
        const { pane: pane1, page: page1 } = await openPhonePane(openPage, srvSsh, { width: 1085, height: 720 });
        await page1.waitForFunction(() => {
          const el = document.querySelector('[data-testid="phone-overlay-msg"]');
          return el && /isn't set up on this server yet/i.test(el.textContent || "");
        }, null, { timeout: 10_000 });
        const msg = await pane1.getByTestId("phone-overlay-msg").innerText();
        assert.match(msg, /coordinator in chat/i);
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

test("browser: idea-3692/idea-3689 focus handoff, Stop phone gap, stop_failed/exited reachability at 390 & 900x420, header chip", { skip, timeout: 120_000 }, async (t) => {
  const host = createFakeDeviceHost({ devices: [], delays: { boot: 220, emuStop: 220 } });
  const srv = await startPhoneServer({ host });
  try {
    await withBrowserSession(
      { signal: t.signal, workTimeoutMs: 110_000, chromium: pw.chromium, exe, serve: async () => ({ baseUrl: srv.baseUrl, close: async () => {} }) },
      async ({ openPage }) => {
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

        const { page, pane } = await openPhonePane(openPage, srv, { width: 1085, height: 640 });
        const startBtn = pane.getByTestId("phone-practice-start-btn");
        await startBtn.waitFor({ state: "visible", timeout: 10_000 });

        // Item 6: at 900x420 idle, header row displays Start practice phone and status chip cleanly, with no duplicate.
        await page.setViewportSize({ width: 900, height: 420 });
        await page.waitForFunction(() => innerWidth === 900 && innerHeight === 420);
        await waitFrames(page, 2);
        const idleChip = await pane.getByTestId("phone-header-status-chip").innerText();
        assert.ok(idleChip.trim().length > 0, "expected one-line header status chip at 900x420 idle");
        assert.equal(await pane.getByTestId("phone-header-status-chip").isVisible(), true);
        assert.equal(await pane.getByTestId("phone-practice-start-btn").count(), 1, "only one Start practice phone button at 900x420");
        const idleSelectTitle = await pane.getByTestId("phone-device-select").getAttribute("title");
        assert.equal(idleSelectTitle, "No online device");

        // Item 3: Start from keyboard -> focus stays off body while starting, then lands on header Stop phone.
        await page.setViewportSize({ width: 1085, height: 640 });
        await page.waitForFunction(() => innerWidth === 1085 && innerHeight === 640);
        assert.equal(await pane.getByTestId("phone-practice-start-btn").count(), 1, "only one Start practice phone button at 1085x640");
        await startBtn.focus();
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => {
          const t = document.querySelector('[data-testid="phone-overlay-title"]')?.textContent || "";
          return /starting practice phone/i.test(t);
        }, null, { timeout: 5_000 });
        await waitFrames(page, 2);
        const whileStartingFocus = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") || document.activeElement?.tagName);
        assert.notEqual(whileStartingFocus, "BODY", "focus must not drop to body while starting");
        await page.waitForFunction(() => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live", null, { timeout: 12_000 });
        await waitFrames(page, 2);
        const afterStartFocus = await page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
        assert.equal(afterStartFocus, "phone-practice-stop-btn", "focus should move to Stop phone after Start completes");

        // Item 5 + 6: header Stop is labeled "Stop phone" with ~20px gap from Disconnect, and select has full name title.
        const stopText = (await pane.getByTestId("phone-practice-stop-btn").innerText()).trim();
        assert.equal(stopText, "Stop phone");
        const gap = await page.evaluate(() => {
          const d = document.querySelector('[data-testid="phone-disconnect-btn"]')?.getBoundingClientRect();
          const s = document.querySelector('[data-testid="phone-practice-stop-btn"]')?.getBoundingClientRect();
          return d && s ? Math.round(s.left - d.right) : -1;
        });
        assert.ok(gap >= 18 && gap <= 24, `expected ~20px gap between Disconnect and Stop phone, got ${gap}px`);
        const liveSelectTitle = await pane.getByTestId("phone-device-select").getAttribute("title");
        assert.ok(liveSelectTitle && liveSelectTitle.length > 0 && liveSelectTitle !== "No online device", `expected full device name title on select, got ${JSON.stringify(liveSelectTitle)}`);

        // Item 6: at 900x420 live, status chip is visible, unclipped, and does not overlap header buttons.
        await page.setViewportSize({ width: 900, height: 420 });
        await page.waitForFunction(() => innerWidth === 900 && innerHeight === 420);
        await waitFrames(page, 3);
        const barCheck = await page.evaluate(() => {
          const chip = document.querySelector('[data-testid="phone-header-status-chip"]');
          const fake = document.querySelector('[data-testid="phone-fake-badge"]');
          const disc = document.querySelector('[data-testid="phone-disconnect-btn"]');
          const stop = document.querySelector('[data-testid="phone-practice-stop-btn"]');
          const ref = document.querySelector('[data-testid="phone-refresh-btn"]');
          const rects = [fake, chip, disc, stop, ref].filter(Boolean).map((el) => ({
            id: el.getAttribute("data-testid"),
            b: el.getBoundingClientRect(),
            sw: el.scrollWidth,
            cw: el.clientWidth,
          }));
          const overlaps = [];
          for (let i = 0; i < rects.length; i++) {
            for (let j = i + 1; j < rects.length; j++) {
              const a = rects[i].b;
              const b = rects[j].b;
              if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) {
                overlaps.push(`${rects[i].id}<->${rects[j].id}`);
              }
            }
          }
          return {
            chipText: chip?.textContent || "",
            chipSw: chip?.scrollWidth || 0,
            chipCw: chip?.clientWidth || 0,
            overlaps,
          };
        });
        assert.equal(barCheck.overlaps.length, 0, `header items overlap at 900x420: ${JSON.stringify(barCheck)}`);
        assert.ok(barCheck.chipText.trim().length > 0, "expected header chip text at 900x420 live");
        assert.ok(barCheck.chipSw <= barCheck.chipCw + 1, `header chip clipped at 900x420: ${JSON.stringify(barCheck)}`);

        // Item 3 + 4: stop_failed moves focus to retry Stop, and Stop stays reachable at 390px and 900x420.
        host.practice.stopFail = 1;
        await page.setViewportSize({ width: 1085, height: 640 });
        await page.waitForFunction(() => innerWidth === 1085 && innerHeight === 640);
        await pane.getByTestId("phone-practice-stop-btn").focus();
        await page.waitForTimeout(450); // past UX M4 auto-focus guard window
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => /couldn't be confirmed stopped/i.test(document.querySelector('[data-testid="phone-overlay-msg"]')?.textContent || ""), null, { timeout: 8_000 });
        await waitFrames(page, 2);
        const afterStopFailFocus = await page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
        assert.equal(afterStopFailFocus, "phone-practice-stop-btn", "focus should move to retry Stop on stop_failed");

        const checkStopReachable = async (label, vp, paneW) => {
          await page.setViewportSize(vp);
          await page.waitForFunction(({ width, height }) => innerWidth === width && innerHeight === height, vp);
          await page.evaluate((w) => {
            const el = document.querySelector('[data-testid="phone-pane"]');
            if (!el) return;
            el.style.width = w || "";
            el.style.maxWidth = w || "";
            const body = el.querySelector(".pp-body");
            if (body) body.scrollTop = 0;
            const ov = el.querySelector('[data-testid="phone-state-overlay"]');
            if (ov) ov.scrollTop = 0;
          }, paneW);
          await waitFrames(page, 3);
          const m = await page.evaluate(() => {
            const bar = document.querySelector(".pp-bar")?.getBoundingClientRect();
            const body = document.querySelector(".pp-body")?.getBoundingClientRect();
            const ov = document.querySelector('[data-testid="phone-state-overlay"]')?.getBoundingClientRect();
            const stopEl = document.querySelector('[data-testid="phone-practice-stop-btn"]');
            const stop = stopEl?.getBoundingClientRect();
            const inBar = Boolean(stopEl?.closest(".pp-bar"));
            const count = document.querySelectorAll('[data-testid="phone-practice-stop-btn"]').length;
            let hitMatches = false;
            if (stop && stopEl) {
              const hit = document.elementFromPoint(stop.left + stop.width / 2, stop.top + stop.height / 2);
              hitMatches = Boolean(hit && (hit === stopEl || stopEl.contains(hit)));
            }
            return { bar, body, ov, stop, inBar, count, hitMatches, vh: window.innerHeight, vw: window.innerWidth, text: stopEl?.textContent?.trim() || "" };
          });
          assert.equal(m.count, 1, `${label}: expected exactly one Stop button`);
          assert.equal(m.text, "Stop practice phone", `${label}: expected Stop practice phone label`);
          assert.ok(m.stop && m.stop.height >= 30, `${label}: Stop button missing or collapsed ${JSON.stringify(m)}`);
          if (paneW === "390px") {
            assert.equal(m.inBar, false, `${label}: at 390x844 Stop belongs in overlay, not header`);
            assert.ok(m.stop.height >= 44, `${label}: Stop button must stay >=44px tall at 390px`);
            assert.ok(m.body && m.stop.top >= m.body.top - 1 && m.stop.bottom <= m.body.bottom + 1, `${label}: Stop button cut off in .pp-body ${JSON.stringify(m)}`);
          } else {
            assert.equal(m.inBar, true, `${label}: at 900x420 Stop must live in the header bar`);
            assert.ok(m.stop.left >= 0 && m.stop.top >= 0 && m.stop.right <= m.vw && m.stop.bottom <= m.vh, `${label}: Stop button outside viewport ${JSON.stringify(m)}`);
            assert.equal(m.hitMatches, true, `${label}: Stop button covered at 900x420 without scrolling ${JSON.stringify(m)}`);
          }
        };

        await checkStopReachable("stop_failed 390", { width: 601, height: 844 }, "390px");
        await checkStopReachable("stop_failed 900x420", { width: 900, height: 420 }, null);

        // Item 5: failed-stop message matches "Stop practice phone" button label.
        const stopFailMsg = await page.evaluate(() => document.querySelector('[data-testid="phone-overlay-msg"]')?.textContent || "");
        assert.match(stopFailMsg, /Press Stop practice phone to try again/i, `expected button-matched stop_failed text, got: ${stopFailMsg}`);

        // UX: after a failed Stop, "Next steps" must not suggest picking another device or reconnecting.
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForFunction(() => innerWidth === 1440 && innerHeight === 900);
        await page.evaluate(() => {
          const el = document.querySelector('[data-testid="phone-pane"]');
          if (el) { el.style.width = ""; el.style.maxWidth = ""; }
        });
        await waitFrames(page, 3);
        const guideCount = await pane.getByTestId("phone-guidance").count();
        if (guideCount > 0) {
          const guideText = (await pane.getByTestId("phone-guidance").innerText()).trim();
          assert.doesNotMatch(guideText, /Pick another device|reconnect/i, `stop_failed guidance must not conflict with Stop retry: ${guideText}`);
        }

        // Retry Stop succeeds -> focus moves to Start practice phone.
        await page.setViewportSize({ width: 1085, height: 640 });
        await page.waitForFunction(() => innerWidth === 1085 && innerHeight === 640);
        await page.evaluate(() => {
          const el = document.querySelector('[data-testid="phone-pane"]');
          if (el) { el.style.width = ""; el.style.maxWidth = ""; }
        });
        await pane.getByTestId("phone-practice-stop-btn").focus();
        await page.waitForTimeout(450); // past UX M4 auto-focus guard window
        await page.keyboard.press("Enter");
        await startBtn.waitFor({ state: "visible", timeout: 10_000 });
        await waitFrames(page, 2);
        const afterStopFocus = await page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
        assert.equal(afterStopFocus, "phone-practice-start-btn", "focus should move to Start practice phone after Stop");

        // Item 3: if the user moves focus elsewhere during Start, focus is NOT stolen.
        await startBtn.focus();
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => /starting practice phone/i.test(document.querySelector('[data-testid="phone-overlay-title"]')?.textContent || ""), null, { timeout: 5_000 });
        await page.getByRole("button", { name: "Ask Overlord" }).focus();
        const movedTargetText = await page.evaluate(() => (document.activeElement?.textContent || "").trim());
        assert.equal(movedTargetText, "Ask Overlord");
        await page.waitForFunction(() => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live", null, { timeout: 12_000 });
        await waitFrames(page, 2);
        const userMovedFocus = await page.evaluate(() => ({
          text: (document.activeElement?.textContent || "").trim(),
          testId: document.activeElement?.getAttribute("data-testid") || "",
        }));
        assert.equal(userMovedFocus.text, "Ask Overlord", `must not steal focus when user moved it to Ask Overlord: ${JSON.stringify(userMovedFocus)}`);
        assert.notEqual(userMovedFocus.testId, "phone-practice-stop-btn");
      },
    );
  } finally {
    await srv.close();
  }
});

test("browser: idea-3692 exited practice phone keeps Stop reachable at 390 and 900x420", { skip, timeout: 90_000 }, async (t) => {
  const host = createFakeDeviceHost({ devices: [] });
  const srv = await startPhoneServer({ host });
  try {
    await withBrowserSession(
      { signal: t.signal, workTimeoutMs: 80_000, chromium: pw.chromium, exe, serve: async () => ({ baseUrl: srv.baseUrl, close: async () => {} }) },
      async ({ openPage }) => {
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

        const { page, pane } = await openPhonePane(openPage, srv, { width: 1085, height: 640 });
        await page.route("**/__vibesquad/device/practice", (route) => {
          if (route.request().method() !== "GET") return route.continue();
          return route.fulfill({
            json: {
              ok: true,
              configured: true,
              canStart: false,
              canStop: true,
              state: "stop_failed",
              lastEvent: "exited",
              deviceId: null,
              error: "The practice phone exited unexpectedly.",
            },
          });
        });
        await pane.getByTestId("phone-refresh-btn").click();
        await page.waitForFunction(() => /exited/i.test(document.querySelector('[data-testid="phone-overlay-msg"]')?.textContent || ""), null, { timeout: 5_000 });

        for (const [label, vp, paneW] of [
          ["exited 390", { width: 601, height: 844 }, "390px"],
          ["exited 900x420", { width: 900, height: 420 }, null],
        ]) {
          await page.setViewportSize(vp);
          await page.waitForFunction(({ width, height }) => innerWidth === width && innerHeight === height, vp);
          await page.evaluate((w) => {
            const el = document.querySelector('[data-testid="phone-pane"]');
            if (!el) return;
            el.style.width = w || "";
            el.style.maxWidth = w || "";
            const body = el.querySelector(".pp-body");
            if (body) body.scrollTop = 0;
            const ov = el.querySelector('[data-testid="phone-state-overlay"]');
            if (ov) ov.scrollTop = 0;
          }, paneW);
          await waitFrames(page, 3);
          const m = await page.evaluate(() => {
            const body = document.querySelector(".pp-body")?.getBoundingClientRect();
            const stopEl = document.querySelector('[data-testid="phone-practice-stop-btn"]');
            const stop = stopEl?.getBoundingClientRect();
            const inBar = Boolean(stopEl?.closest(".pp-bar"));
            const count = document.querySelectorAll('[data-testid="phone-practice-stop-btn"]').length;
            let hitMatches = false;
            if (stop && stopEl) {
              const hit = document.elementFromPoint(stop.left + stop.width / 2, stop.top + stop.height / 2);
              hitMatches = Boolean(hit && (hit === stopEl || stopEl.contains(hit)));
            }
            const chip = document.querySelector('[data-testid="phone-header-status-chip"]');
            return {
              body,
              stop,
              inBar,
              count,
              hitMatches,
              vw: window.innerWidth,
              vh: window.innerHeight,
              text: stopEl?.textContent?.trim() || "",
              chipText: chip?.textContent?.trim() || "",
            };
          });
          assert.equal(m.count, 1, `${label}: expected exactly one Stop button`);
          assert.equal(m.text, "Stop practice phone", `${label}: expected Stop practice phone label`);
          assert.ok(m.stop && m.stop.height >= 30, `${label}: Stop missing ${JSON.stringify(m)}`);
          if (paneW === "390px") {
            assert.equal(m.inBar, false, `${label}: at 390x844 Stop belongs in overlay`);
            assert.ok(m.stop.height >= 44, `${label}: Stop height ${m.stop.height} < 44`);
            assert.ok(m.body && m.stop.top >= m.body.top - 1 && m.stop.bottom <= m.body.bottom + 1, `${label}: Stop cut off at 390px ${JSON.stringify(m)}`);
          } else {
            assert.equal(m.inBar, true, `${label}: at 900x420 Stop must be in header bar`);
            assert.ok(m.stop.left >= 0 && m.stop.top >= 0 && m.stop.right <= m.vw && m.stop.bottom <= m.vh, `${label}: Stop outside viewport ${JSON.stringify(m)}`);
            assert.equal(m.hitMatches, true, `${label}: Stop covered at 900x420 without scrolling ${JSON.stringify(m)}`);
            assert.match(m.chipText, /exited/i, `${label}: header chip must explain what went wrong, got ${JSON.stringify(m.chipText)}`);
          }
        }
      },
    );
  } finally {
    await srv.close();
  }
});

test("browser: short-window 900x420 header bar actions work without scrolling (idle, stop_failed, exited), no duplicates, no overlap, chip 'below' accuracy", { skip, timeout: 120_000 }, async (t) => {
  const host = createFakeDeviceHost({ devices: [], delays: { boot: 150, emuStop: 150 } });
  const srv = await startPhoneServer({ host });
  try {
    await withBrowserSession(
      { signal: t.signal, workTimeoutMs: 110_000, chromium: pw.chromium, exe, serve: async () => ({ baseUrl: srv.baseUrl, close: async () => {} }) },
      async ({ openPage }) => {
        const waitFrames = (page, count = 3) =>
          page.evaluate(
            (n) =>
              new Promise((resolve) => {
                let left = n;
                const step = () => { if (--left <= 0) resolve(); else requestAnimationFrame(step); };
                requestAnimationFrame(step);
              }),
            count,
          );

        const assertBarClean = async (page, label) => {
          const info = await page.evaluate(() => {
            const bar = document.querySelector(".pp-bar");
            if (!bar) return { error: "no bar" };
            const barRect = bar.getBoundingClientRect();
            const items = [...bar.querySelectorAll("select, button, .pp-pill, .pp-header-chip")]
              .filter((el) => {
                const s = window.getComputedStyle(el);
                return s.display !== "none" && s.visibility !== "hidden" && el.getBoundingClientRect().width > 0;
              });
            const overlaps = [];
            for (let i = 0; i < items.length; i++) {
              for (let j = i + 1; j < items.length; j++) {
                if (items[i].contains(items[j]) || items[j].contains(items[i])) continue;
                const a = items[i].getBoundingClientRect();
                const b = items[j].getBoundingClientRect();
                if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) {
                  overlaps.push(`${items[i].getAttribute("data-testid") || items[i].tagName}<->${items[j].getAttribute("data-testid") || items[j].tagName}`);
                }
              }
            }
            const clipped = items
              .filter((el) => el.tagName !== "SELECT")
              .filter((el) => el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > barRect.right + 1 || el.getBoundingClientRect().right > window.innerWidth + 1)
              .map((el) => ({ id: el.getAttribute("data-testid") || el.tagName, sw: el.scrollWidth, cw: el.clientWidth, text: el.textContent?.trim() }));
            return { overlaps, clipped };
          });
          assert.equal(info.error, undefined, `${label}: ${info.error}`);
          assert.deepEqual(info.overlaps, [], `${label}: header overlap: ${JSON.stringify(info)}`);
          assert.deepEqual(info.clipped, [], `${label}: header clipped: ${JSON.stringify(info)}`);
        };

        const assertBtnDirectlyClickable = async (page, testId, expectedLabel, label) => {
          const info = await page.evaluate((id) => {
            const matches = [...document.querySelectorAll(`[data-testid="${id}"]`)];
            const el = matches[0];
            if (!el) return { count: 0 };
            const r = el.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return {
              count: matches.length,
              inBar: Boolean(el.closest(".pp-bar")),
              text: (el.textContent || "").trim(),
              inViewport: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
              uncovered: Boolean(hit && (hit === el || el.contains(hit))),
              hitTag: hit?.tagName || "",
              hitId: hit?.getAttribute("data-testid") || "",
              rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
              vw: window.innerWidth,
              vh: window.innerHeight,
            };
          }, testId);
          assert.equal(info.count, 1, `${label}: expected exactly 1 ${testId}, got ${info.count}`);
          assert.equal(info.inBar, true, `${label}: ${testId} must be in header bar`);
          assert.equal(info.text, expectedLabel, `${label}: unexpected label ${info.text}`);
          assert.equal(info.inViewport, true, `${label}: button rect outside viewport: ${JSON.stringify(info)}`);
          assert.equal(info.uncovered, true, `${label}: button covered at center via elementFromPoint: ${JSON.stringify(info)}`);
        };

        const { page, pane } = await openPhonePane(openPage, srv, { width: 900, height: 420 });
        await pane.getByTestId("phone-practice-start-btn").waitFor({ state: "visible", timeout: 10_000 });
        await waitFrames(page, 3);

        // 1. IDLE at 900x420: Start practice phone is in header, uncovered, no scroll needed, pressing it starts & focuses visible Stop phone.
        await assertBtnDirectlyClickable(page, "phone-practice-start-btn", "Start practice phone", "idle 900x420");
        await assertBarClean(page, "idle 900x420");
        await pane.getByTestId("phone-practice-start-btn").click();
        await page.waitForFunction(() => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live", null, { timeout: 12_000 });
        await waitFrames(page, 3);
        const liveFocus = await page.evaluate(() => {
          const el = document.activeElement;
          const r = el?.getBoundingClientRect();
          return {
            testId: el?.getAttribute("data-testid") || "",
            inBar: Boolean(el?.closest(".pp-bar")),
            inViewport: Boolean(r && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight),
          };
        });
        assert.equal(liveFocus.testId, "phone-practice-stop-btn", `expected focus on visible Stop phone after header Start: ${JSON.stringify(liveFocus)}`);
        assert.equal(liveFocus.inBar && liveFocus.inViewport, true, `focused Stop phone must be visible in header bar: ${JSON.stringify(liveFocus)}`);
        await assertBarClean(page, "live 900x420");

        // 2. STOP_FAILED at 900x420: Stop practice phone is in header, uncovered, no scroll needed; pressing it retries & focuses visible Start practice phone.
        host.practice.stopFail = 1;
        await page.waitForTimeout(450); // past UX M4 auto-focus guard window
        await pane.getByTestId("phone-practice-stop-btn").click();
        await page.waitForFunction(() => /stop failed, retry/i.test(document.querySelector('[data-testid="phone-header-status-chip"]')?.textContent || ""), null, { timeout: 8_000 });
        await waitFrames(page, 3);
        await assertBtnDirectlyClickable(page, "phone-practice-stop-btn", "Stop practice phone", "stop_failed 900x420");
        await assertBarClean(page, "stop_failed 900x420");
        const stopFailChip = (await pane.getByTestId("phone-header-status-chip").innerText()).trim();
        assert.match(stopFailChip, /Stop failed, retry/i);
        const stopFailFocus = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") || "");
        assert.equal(stopFailFocus, "phone-practice-stop-btn", "focus should land on visible header Stop practice phone after stop_failed");

        // Press visible header Stop practice phone to retry -> succeeds and hands focus to visible header Start practice phone.
        await pane.getByTestId("phone-practice-stop-btn").click();
        await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="phone-practice-start-btn"]')), null, { timeout: 10_000 });
        await waitFrames(page, 3);
        await assertBtnDirectlyClickable(page, "phone-practice-start-btn", "Start practice phone", "post-retry idle 900x420");
        const postRetryFocus = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") || "");
        assert.equal(postRetryFocus, "phone-practice-start-btn", "focus should land on visible header Start practice phone after retry Stop succeeds");

        // 3. EXITED at 900x420: Stop practice phone is in header, uncovered; pressing it sends POST /practice/stop and hands focus to visible Start practice phone.
        let stopPosts = 0;
        let practiceMode = "exited";
        const routeFn = (route) => {
          const url = route.request().url();
          if (route.request().method() === "POST" && url.endsWith("/practice/stop")) {
            stopPosts++;
            practiceMode = "idle";
            return route.fulfill({
              json: { ok: true, configured: true, canStart: true, canStop: false, state: "idle", lastEvent: "stopped", deviceId: null, error: null },
            });
          }
          if (route.request().method() === "GET" && url.endsWith("/practice")) {
            if (practiceMode === "exited") {
              return route.fulfill({
                json: {
                  ok: true, configured: true, canStart: false, canStop: true, state: "stop_failed",
                  lastEvent: "exited", deviceId: null, error: "The practice phone exited unexpectedly.",
                },
              });
            }
            return route.fulfill({
              json: { ok: true, configured: true, canStart: true, canStop: false, state: "idle", lastEvent: "stopped", deviceId: null, error: null },
            });
          }
          return route.continue();
        };
        await page.route(/\/__vibesquad\/device\/practice(?:\/stop)?(?:\?|$)/, routeFn);
        await pane.getByTestId("phone-refresh-btn").click();
        await page.waitForFunction(() => /exited/i.test(document.querySelector('[data-testid="phone-header-status-chip"]')?.textContent || ""), null, { timeout: 5_000 });
        await waitFrames(page, 3);
        await assertBtnDirectlyClickable(page, "phone-practice-stop-btn", "Stop practice phone", "exited 900x420");
        await assertBarClean(page, "exited 900x420");
        await pane.getByTestId("phone-practice-stop-btn").click();
        await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="phone-practice-start-btn"]')), null, { timeout: 10_000 });
        await waitFrames(page, 3);
        assert.equal(stopPosts, 1, "expected clicking header Stop on exited state to call POST /practice/stop");
        const postExitFocus = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") || "");
        assert.equal(postExitFocus, "phone-practice-start-btn", "expected focus on visible header Start practice phone after exited Stop");
        await page.unroute(/\/__vibesquad\/device\/practice(?:\/stop)?(?:\?|$)/, routeFn);

        // 4. Item 4: at 1440x510 (<=520px so chip enabled), if nothing is below and out of view, chip must NOT say "below".
        await page.setViewportSize({ width: 1440, height: 510 });
        await page.waitForFunction(() => innerWidth === 1440 && innerHeight === 510);
        await waitFrames(page, 3);
        const tallChipInfo = await page.evaluate(() => {
          const body = document.querySelector(".pp-body");
          const ov = document.querySelector('[data-testid="phone-state-overlay"]');
          const center = body?.closest(".shell-v2-cockpit-center");
          const clipBottom = Math.min(window.innerHeight, center ? center.getBoundingClientRect().bottom : window.innerHeight);
          const bodyRect = body?.getBoundingClientRect();
          const ovRect = ov?.getBoundingClientRect();
          const anythingBelow = Boolean(
            (body && body.scrollHeight - body.clientHeight > 8) ||
            (ov && ov.scrollHeight - ov.clientHeight > 4) ||
            (bodyRect && body && body.scrollHeight > 4 && bodyRect.bottom > clipBottom + 4) ||
            (ovRect && ov && ov.scrollHeight > 4 && ovRect.bottom > clipBottom + 4),
          );
          const chip = document.querySelector('[data-testid="phone-header-status-chip"]');
          return { anythingBelow, chipText: chip?.textContent?.trim() || "" };
        });
        if (!tallChipInfo.anythingBelow) {
          assert.equal(/below/i.test(tallChipInfo.chipText), false, `chip must not say 'below' when nothing is out of view: ${JSON.stringify(tallChipInfo)}`);
        }
      },
    );
  } finally {
    await srv.close();
  }
});

test("browser: focus intent ends when Connect settles in reconnecting and never grabs focus later", { skip, timeout: 90_000 }, async (t) => {
  const host = createFakeDeviceHost({ devices: [{ id: "dev_focusintent01", kind: "emulator", state: "device" }] });
  const srv = await startPhoneServer({ host });
  try {
    await withBrowserSession(
      { signal: t.signal, workTimeoutMs: 80_000, chromium: pw.chromium, exe, serve: async () => ({ baseUrl: srv.baseUrl, close: async () => {} }) },
      async ({ openPage }) => {
        const waitFrames = (page, count = 2) =>
          page.evaluate(
            (n) =>
              new Promise((resolve) => {
                let left = n;
                const step = () => { if (--left <= 0) resolve(); else requestAnimationFrame(step); };
                requestAnimationFrame(step);
              }),
            count,
          );

        const { page, pane } = await openPhonePane(openPage, srv, { width: 1085, height: 640 });
        await page.waitForFunction(() => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live", null, { timeout: 10_000 });
        await pane.getByTestId("phone-disconnect-btn").click();
        await page.waitForFunction(() => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "ended", null, { timeout: 5_000 });

        // Fail the first Connect attempt with 500 so it enters "reconnecting", then let retry succeed.
        let sessionAttempts = 0;
        const sessionRoute = (route) => {
          if (route.request().method() !== "POST") return route.continue();
          sessionAttempts++;
          if (sessionAttempts === 1) {
            return route.fulfill({ status: 500, json: { ok: false, code: "TEMP_ERROR", error: "Temporary failure" } });
          }
          return route.continue();
        };
        await page.route("**/__vibesquad/device/*/session", sessionRoute);
        await pane.getByTestId("phone-connect-btn").focus();
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "reconnecting", null, { timeout: 5_000 });
        // Ensure focus is on document.body (as happens after Connect button unmounts).
        await page.evaluate(() => {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        });
        await page.waitForFunction(() => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live", null, { timeout: 10_000 });
        await waitFrames(page, 3);
        const activeAfterReconnect = await page.evaluate(() => ({
          tag: document.activeElement?.tagName || "",
          testId: document.activeElement?.getAttribute("data-testid") || "",
        }));
        assert.equal(activeAfterReconnect.tag, "BODY", `stale Connect intent must not grab focus after reconnecting succeeds: ${JSON.stringify(activeAfterReconnect)}`);
        assert.notEqual(activeAfterReconnect.testId, "phone-disconnect-btn");
        await page.unroute("**/__vibesquad/device/*/session", sessionRoute);
      },
    );
  } finally {
    await srv.close();
  }
});

test("browser: idea-3692 Cancel while starting aborts boot cleanly at 1085x640, 390px, and 900x420 and restores focus", { skip, timeout: 90_000 }, async (t) => {
  const host = createFakeDeviceHost({ devices: [], delays: { boot: 8000 } });
  const srv = await startPhoneServer({ host });
  try {
    await withBrowserSession(
      { signal: t.signal, workTimeoutMs: 80_000, chromium: pw.chromium, exe, serve: async () => ({ baseUrl: srv.baseUrl, close: async () => {} }) },
      async ({ openPage }) => {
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

        const { page, pane } = await openPhonePane(openPage, srv, { width: 1085, height: 640 });
        const startBtn = pane.getByTestId("phone-practice-start-btn");
        await startBtn.waitFor({ state: "visible", timeout: 10_000 });
        await startBtn.focus();
        await page.keyboard.press("Enter");

        const cancelBtn = pane.getByTestId("phone-practice-cancel-btn");
        await cancelBtn.waitFor({ state: "visible", timeout: 5_000 });
        await waitFrames(page, 2);

        // Focus moves onto Cancel while starting so keyboard users can immediately abort.
        const focusWhileStarting = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") || document.activeElement?.tagName);
        assert.equal(focusWhileStarting, "phone-practice-cancel-btn", "focus should move to Cancel while starting");
        assert.equal(await pane.getByTestId("phone-practice-cancel-btn").count(), 1, "only one Cancel button at 1085x640");
        assert.match(await pane.getByTestId("phone-overlay-msg").innerText(), /Press Cancel to stop starting/i);

        // Check Cancel placement at 390px (overlay) and 900x420 (header, uncovered, no duplicate).
        for (const [label, vp, paneW] of [
          ["cancel 390", { width: 601, height: 844 }, "390px"],
          ["cancel 900x420", { width: 900, height: 420 }, null],
        ]) {
          await page.setViewportSize(vp);
          await page.waitForFunction(({ width, height }) => innerWidth === width && innerHeight === height, vp);
          await page.evaluate((w) => {
            const el = document.querySelector('[data-testid="phone-pane"]');
            if (!el) return;
            el.style.width = w || "";
            el.style.maxWidth = w || "";
          }, paneW);
          await waitFrames(page, 3);
          const m = await page.evaluate(() => {
            const body = document.querySelector(".pp-body")?.getBoundingClientRect();
            const el = document.querySelector('[data-testid="phone-practice-cancel-btn"]');
            const r = el?.getBoundingClientRect();
            const inBar = Boolean(el?.closest(".pp-bar"));
            const count = document.querySelectorAll('[data-testid="phone-practice-cancel-btn"]').length;
            let hitMatches = false;
            if (r && el) {
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              hitMatches = Boolean(hit && (hit === el || el.contains(hit)));
            }
            return { body, r, inBar, count, hitMatches, vw: window.innerWidth, vh: window.innerHeight };
          });
          assert.equal(m.count, 1, `${label}: expected exactly one Cancel button`);
          if (paneW === "390px") {
            assert.equal(m.inBar, false, `${label}: at 390px Cancel belongs in overlay`);
            assert.ok(m.r && m.r.height >= 44, `${label}: Cancel height < 44px`);
            assert.ok(m.body && m.r && m.r.bottom <= m.body.bottom + 1, `${label}: Cancel clipped in .pp-body`);
          } else {
            assert.equal(m.inBar, true, `${label}: at 900x420 Cancel belongs in header bar`);
            assert.ok(m.r && m.r.right <= m.vw && m.r.bottom <= m.vh, `${label}: Cancel outside viewport`);
            assert.equal(m.hitMatches, true, `${label}: Cancel covered at 900x420`);
          }
        }

        // Return to desktop size and trigger Cancel via keyboard.
        await page.setViewportSize({ width: 1085, height: 640 });
        await page.waitForFunction(() => innerWidth === 1085 && innerHeight === 640);
        await page.evaluate(() => {
          const el = document.querySelector('[data-testid="phone-pane"]');
          if (el) { el.style.width = ""; el.style.maxWidth = ""; }
        });
        await waitFrames(page, 2);
        await pane.getByTestId("phone-practice-cancel-btn").focus();
        await page.keyboard.press("Enter");

        await startBtn.waitFor({ state: "visible", timeout: 8_000 });
        await waitFrames(page, 2);
        const focusAfterCancel = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") || document.activeElement?.tagName);
        assert.equal(focusAfterCancel, "phone-practice-start-btn", "focus should return to Start practice phone after Cancel");
        assert.equal(host.ownedEmulators.size, 0, "cancelled start must leave no owned emulator");
      },
    );
  } finally {
    await srv.close();
  }
});

test("browser: crossing 520px mid-start moves Cancel cleanly and direct running Start hands focus to Stop (idea-3730)", { skip, timeout: 90_000 }, async (t) => {
  const host = createFakeDeviceHost({ devices: [] });
  let releaseBoot;
  const origBoot = host.bootEmulator.bind(host);
  host.bootEmulator = async (avd, opts) => {
    await new Promise((resolve) => {
      releaseBoot = resolve;
      opts?.signal?.addEventListener("abort", resolve, { once: true });
    });
    if (opts?.signal?.aborted) throw Object.assign(new Error("aborted"), { code: "ABORTED" });
    return origBoot(avd, opts);
  };
  const srv = await startPhoneServer({ host });
  try {
    await withBrowserSession(
      { signal: t.signal, workTimeoutMs: 80_000, chromium: pw.chromium, exe, serve: async () => ({ baseUrl: srv.baseUrl, close: async () => {} }) },
      async ({ openPage }) => {
        const waitFrames = (page, count = 2) =>
          page.evaluate(
            (n) => new Promise((resolve) => {
              let left = n;
              const step = () => { if (--left <= 0) resolve(); else requestAnimationFrame(step); };
              requestAnimationFrame(step);
            }),
            count,
          );
        const { page, pane } = await openPhonePane(openPage, srv, { width: 1085, height: 640 });
        const startBtn = pane.getByTestId("phone-practice-start-btn");
        await startBtn.waitFor({ state: "visible", timeout: 10_000 });
        await startBtn.click();
        await pane.getByTestId("phone-practice-cancel-btn").waitFor({ state: "visible", timeout: 5_000 });

        // Cross below 520px mid-start: Cancel moves into the header bar.
        await page.setViewportSize({ width: 900, height: 420 });
        await page.waitForFunction(() => innerWidth === 900 && innerHeight === 420);
        await waitFrames(page, 3);
        const below = await page.evaluate(() => {
          const el = document.querySelector('[data-testid="phone-practice-cancel-btn"]');
          const chip = document.querySelector('[data-testid="phone-header-status-chip"]');
          return {
            inBar: Boolean(el?.closest(".pp-bar")),
            chipText: chip?.textContent?.trim() || "",
            count: document.querySelectorAll('[data-testid="phone-practice-cancel-btn"]').length,
          };
        });
        assert.equal(below.count, 1);
        assert.equal(below.inBar, true, `expected Cancel in header bar below 520px: ${JSON.stringify(below)}`);
        assert.match(below.chipText, /Starting phone/i);

        // Cross back above 520px mid-start: Cancel moves back to the overlay.
        await page.setViewportSize({ width: 1085, height: 640 });
        await page.waitForFunction(() => innerWidth === 1085 && innerHeight === 640);
        await waitFrames(page, 3);
        const above = await page.evaluate(() => {
          const el = document.querySelector('[data-testid="phone-practice-cancel-btn"]');
          return {
            inBar: Boolean(el?.closest(".pp-bar")),
            count: document.querySelectorAll('[data-testid="phone-practice-cancel-btn"]').length,
          };
        });
        assert.equal(above.count, 1);
        assert.equal(above.inBar, false, `expected Cancel back in overlay above 520px: ${JSON.stringify(above)}`);

        // Complete boot and verify streaming + Stop button works.
        releaseBoot?.();
        await page.waitForFunction(() => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live", null, { timeout: 10_000 });
        await pane.getByTestId("phone-practice-stop-btn").waitFor({ state: "visible", timeout: 5_000 });
        await page.waitForTimeout(450); // past UX M4 auto-focus guard window
        await pane.getByTestId("phone-practice-stop-btn").click();
        await startBtn.waitFor({ state: "visible", timeout: 10_000 });

        // Now simulate server answering POST /practice/start with state: "running" directly.
        const directDevId = "dev_directrun01";
        host.setDevices([{ id: directDevId, serial: directDevId, state: "device", kind: "emulator" }]);
        await page.route("**/__vibesquad/device/practice/start", async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              configured: true,
              state: "running",
              deviceId: directDevId,
              startedAt: null,
              elapsedMs: null,
              canStart: false,
              canCancel: false,
              canStop: true,
              stopUnavailableReason: null,
              error: null,
              errorCode: null,
              unconfirmed: false,
              lastEvent: null,
            }),
          });
        });
        await page.route("**/__vibesquad/device/practice", async (route) => {
          if (route.request().method() !== "GET") return route.continue();
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              configured: true,
              state: "running",
              deviceId: directDevId,
              startedAt: null,
              elapsedMs: null,
              canStart: false,
              canCancel: false,
              canStop: true,
              stopUnavailableReason: null,
              error: null,
              errorCode: null,
              unconfirmed: false,
              lastEvent: null,
            }),
          });
        });
        await startBtn.focus();
        await startBtn.click();
        await page.waitForFunction(() => document.querySelector('[data-testid="phone-pane"]')?.getAttribute("data-phase") === "live", null, { timeout: 10_000 });
        await waitFrames(page, 3);
        const directFocus = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") || "");
        assert.equal(directFocus, "phone-practice-stop-btn", "direct running Start must hand focus to Stop phone");

        // UX M4: accidental double-tap / Enter right after auto-focus on Stop (< 400 ms) is ignored.
        let stopHits = 0;
        await page.route("**/__vibesquad/device/practice/stop", async (route) => {
          stopHits++;
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({
              ok: false,
              configured: true,
              state: "stop_failed",
              deviceId: directDevId,
              canStart: false,
              canCancel: false,
              canStop: true,
              error: "The practice phone couldn't be confirmed stopped yet. Press Stop to try again.",
              lastEvent: null,
              elapsedMs: 0,
            }),
          });
        });
        await page.keyboard.press("Enter");
        await page.waitForTimeout(80);
        assert.equal(stopHits, 0, "immediate Enter right after Start auto-focuses Stop must be ignored (400 ms guard)");
        const guardNote = pane.getByTestId("phone-stop-guard-note");
        assert.equal(await guardNote.isVisible(), true, "deliberate press inside 400 ms guard must show a brief not-ready message, never nothing");

        // After the 400 ms window, held-key repeat events (Enter/Space ev.repeat=true) must be ignored.
        await page.waitForTimeout(400);
        const repeatPrevented = await page.evaluate(() => {
          const btn = document.querySelector('[data-testid="phone-practice-stop-btn"]');
          if (!btn) return { enter: false, space: false };
          const enterEv = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
          const spaceEv = new KeyboardEvent("keydown", { key: " ", repeat: true, bubbles: true, cancelable: true });
          btn.dispatchEvent(enterEv);
          btn.dispatchEvent(spaceEv);
          return { enter: enterEv.defaultPrevented, space: spaceEv.defaultPrevented };
        });
        assert.deepEqual(repeatPrevented, { enter: true, space: true }, "repeated Enter/Space keydown on Stop must be prevented");
        assert.equal(stopHits, 0, "repeated keydown events must not send POST /practice/stop");

        await page.keyboard.press("Enter");
        await page.waitForFunction(() => /stop failed, retry/i.test(document.querySelector('[data-testid="phone-header-status-chip"]')?.textContent || ""), null, { timeout: 5_000 });
        assert.equal(stopHits, 1, "Enter after 400 ms guard must send POST /practice/stop");
        assert.equal(await guardNote.count(), 0, "guard note must clear when Stop proceeds");

        // UX M3: when live + stop_failed, status pill ("Live · In control") is hidden beside "Stop failed, retry",
        // and the inline error matches the visible "Stop phone" button label.
        assert.equal(await pane.getByTestId("phone-status-pill").count(), 0, "Live pill must not show beside Stop failed, retry");
        const liveErrText = (await pane.getByTestId("phone-practice-error").innerText()).trim();
        assert.match(liveErrText, /Press Stop phone to try again/i, `expected Stop phone label match while live, got: ${liveErrText}`);
      },
    );
  } finally {
    releaseBoot?.();
    await srv.close();
  }
});
