import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { browserSkipReason, closeServer, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const DIST = process.env.VS_TEST_DIST ? path.resolve(process.env.VS_TEST_DIST) : path.resolve("dist");
const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".png": "image/png",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
};

const TEAMS = {
  folders: [],
  teams: [
    {
      id: "alpha",
      name: "Alpha Project",
      color: "#8b5cf6",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "ui", name: "Interface", code: "ui" },
      ],
    },
  ],
};

function startFixtureServer({ agents, decisions, limitsPayload }) {
  const sseClients = new Set();
  let runnerUp = true;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    if (p === "/api/teams") return res.end(JSON.stringify(TEAMS));
    if (p === "/api/auth/status") {
      return res.end(JSON.stringify({ localAccess: "owner", role: "owner", hostLabel: "Home PC", headless: false }));
    }
    if (p === "/__vibesquad/health") {
      return res.end(JSON.stringify({ ok: true, localAccess: "owner", role: "owner" }));
    }
    if (p === "/__vibesquad/first-run/status") {
      return res.end(JSON.stringify({ ready: true, providers: [], git: { installed: true } }));
    }
    if (p === "/__vibesquad/runner/status") {
      return res.end(JSON.stringify({ enabled: true }));
    }
    if (p === "/__vibesquad/scheduler/status") {
      return res.end(JSON.stringify({ ok: true, projects: { alpha: { waveNumber: 1 } }, work: [], promises: [] }));
    }
    if (p === "/__vibesquad/decisions") {
      return res.end(JSON.stringify({ ok: true, items: decisions.current, count: decisions.current.length, agentsOk: true }));
    }
    if (p === "/__vibesquad/providers/usage-limits") {
      return res.end(JSON.stringify(limitsPayload));
    }
    if (p.startsWith("/__vibesquad/providers/usage")) {
      return res.end(JSON.stringify({
        ok: true,
        limits: limitsPayload.providers.flatMap((row) => row.limits),
        providers: limitsPayload.providers,
        creditThresholdUsd: 10,
        lanes: [],
        byRole: [],
        quotaAlerts: [],
      }));
    }
    if (p.startsWith("/__vibesquad/providers/quota-alerts")) {
      return res.end(JSON.stringify({ quotaAlerts: [], tripwireAlerts: [] }));
    }
    if (p === "/__vibesquad/runner/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(": ok\n\n");
      res.write(`data: ${JSON.stringify({ kind: runnerUp ? "connected" : "disconnected" })}\n\n`);
      res.write(`data: ${JSON.stringify({ kind: "roster", agents: agents.current })}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    if (/^\/runner\/agents\/[^/]+\/timeline/.test(p)) {
      return res.end(JSON.stringify({ entries: [], hasOlder: false }));
    }
    if (p.startsWith("/__vibesquad/")) {
      return res.end(JSON.stringify({ ok: true, items: [], cards: [], settings: {}, projects: [], promises: [] }));
    }
    let filePath = path.join(DIST, p === "/" ? "index.html" : decodeURIComponent(p));
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) filePath = path.join(DIST, "index.html");
    res.setHeader("content-type", MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream");
    fs.createReadStream(filePath).on("error", () => { res.statusCode = 404; res.end("Not found"); }).pipe(res);
  });

  return {
    server,
    async start() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    emit(ev) {
      for (const client of sseClients) client.write(`data: ${JSON.stringify(ev)}\n\n`);
    },
    setRunnerUp(up) {
      runnerUp = up;
    },
    dropAll() {
      for (const client of sseClients) {
        client.end();
        sseClients.delete(client);
      }
    },
    close() {
      for (const client of sseClients) client.destroy();
      sseClients.clear();
      return closeServer(server);
    },
  };
}

function makeLimits(now) {
  const checkedAt = new Date(now - 60_000).toISOString();
  return {
    costsPending: true,
    creditThresholdUsd: 10,
    providers: [
      {
        id: "claude",
        label: "Claude",
        family: "claude",
        custom: false,
        status: "ok",
        statusDetail: "",
        limits: [{ provider: "claude", window: "5h", usedPct: 60, resetsAt: new Date(now + 3600_000).toISOString(), checkedAt }],
        credits: [],
        subCaps: [],
        agents: { live: 0, byRole: {} },
        spendTodayUsd: 0,
        spend7dUsd: 0,
        spendUsd: 0,
        units: 0,
        costPerUnit: null,
        firstTryPassRate: null,
        reviews: { given: 0, received: 0 },
        failovers: { in: 0, out: 0, allCapped: 0, windowDays: 7 },
        readyTime: null,
      },
    ],
  };
}

function initStorage(notificationMode) {
  const notifScript = notificationMode === "missing"
    ? "try { delete window.Notification; } catch { Object.defineProperty(window, 'Notification', { value: undefined, configurable: true }); }"
    : `
      window.__osNotifs = [];
      window.Notification = class MockNotification {
        static permission = ${JSON.stringify(notificationMode)};
        static requestPermission = async () => ${JSON.stringify(notificationMode)};
        constructor(title, options) {
          window.__osNotifs.push({ title, body: options?.body ?? "", tag: options?.tag ?? "" });
        }
      };
    `;
  return `
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.team", "alpha");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({
      "app.theme": "dark",
      "app.vibe": "boring",
      "notify.sound": false,
      "notify.permission": true,
      "notify.needsYou": true,
      "notify.finished": true,
      "notify.errored": true
    }));
    ${notifScript}
  `;
}

const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 360, height: 640 },
];

for (const vp of VIEWPORTS) {
  test(`phone ${vp.width}x${vp.height}: in-app alert toast without OS permission, no double-up when granted, badge, restart recovery, and 2-tap limits`, { skip }, async (t) => {
    const now = Date.now();
    const baseAgents = [
      {
        id: "rn-lead",
        title: "Alpha Overlord",
        status: "running",
        provider: "claude",
        model: "claude-opus-4-6",
        cwd: "/ws/alpha",
        updatedAt: new Date(now - 30_000).toISOString(),
        labels: { team: "alpha", lane: "hub", role: "lead", profile: "claude-opus" },
      },
      {
        id: "rn-worker",
        title: "alpha · ui · menu fix",
        status: "running",
        provider: "codex",
        cwd: "/ws/alpha",
        updatedAt: new Date(now - 20_000).toISOString(),
        labels: { team: "alpha", lane: "ui", role: "worker" },
      },
      {
        id: "rn-preexisting",
        title: "alpha · ui · old wait",
        status: "idle",
        provider: "codex",
        cwd: "/ws/alpha",
        updatedAt: new Date(now - 90_000).toISOString(),
        labels: { team: "alpha", lane: "ui", role: "worker", "needs-you": "pick", "needs-you-reason": "Already waiting" },
      },
    ];
    const agents = { current: structuredClone(baseAgents) };
    const decisions = {
      current: [
        { id: "ny-00000000000000002001", kind: "yesno", source: "log", ask: "Ship option A?", decides: "Picks A.", lean: "Yes", squad: "alpha", lane: "hub", ts: now - 120_000, structured: true, asker: { id: "rn-lead", title: "Alpha Overlord" } },
        { id: "ny-00000000000000002002", kind: "yesno", source: "log", ask: "Keep default spacing?", decides: "Sets padding.", lean: "Yes", squad: "alpha", lane: "ui", ts: now - 60_000, structured: true, asker: { id: "rn-lead", title: "Alpha Overlord" } },
      ],
    };
    const fixture = startFixtureServer({ agents, decisions, limitsPayload: makeLimits(now) });
    const baseUrl = await fixture.start();
    t.after(() => fixture.close());

    // withBrowserSession starts workTimeoutMs after slot acquisition so queue waits never consume the test budget (idea-4530).
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, ensure: async () => {}, serve: async () => ({ baseUrl, close: async () => {} }) }, async ({ browser }) => {
      // 1. OS permission denied: initial waiting agent does NOT spam; new needs-you shows tappable toast above tab bar;
      //    finished reply toast opens worker chat; Needs you badge shows "2"; restart recovery clears health word; limits in 2 taps.
      const ctxDenied = await browser.newContext({ viewport: vp, hasTouch: true, isMobile: true, colorScheme: "dark" });
      try {
        await ctxDenied.addInitScript(initStorage("denied"));
        const page = await ctxDenied.newPage();
        await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
        await page.getByTestId("phone-cockpit").waitFor({ timeout: 15_000 });
        await page.waitForTimeout(300);

        // No spam for pre-existing waiting agent on initial load.
        assert.equal(await page.getByTestId("pin-toast").count(), 0, "pre-existing needs-you must not toast on load");

        // Needs you tab count badge visible and unclipped with count 2.
        const badgeInfo = await page.evaluate(() => {
          const tab = document.querySelector("#shell-v2-phone-tab-needs");
          const badge = tab?.querySelector(".shell-v2-decide-count");
          if (!tab || !badge) return null;
          const tr = tab.getBoundingClientRect();
          const br = badge.getBoundingClientRect();
          return { text: badge.textContent?.trim(), w: br.width, h: br.height, insideTab: br.right <= tr.right + 1 && br.left >= tr.left - 1 };
        });
        assert.ok(badgeInfo, "Needs you count badge must render when open items exist");
        assert.equal(badgeInfo.text, "2");
        assert.ok(badgeInfo.w > 0 && badgeInfo.h > 0 && badgeInfo.insideTab, `badge clipped: ${JSON.stringify(badgeInfo)}`);

        // Restart recovery (real SSE disconnect then connect event).
        fixture.emit({ kind: "disconnected" });
        await page.getByTestId("phone-health-word").waitFor({ timeout: 5_000 });
        assert.match((await page.getByTestId("phone-health-word").innerText()).trim(), /Offline/i);
        assert.ok(await page.locator(".vs-unknown").count() > 0, ".vs-unknown shown while disconnected");

        fixture.emit({ kind: "connected" });
        await page.waitForFunction(() => !document.querySelector('[data-testid="phone-health-word"]') && document.querySelectorAll(".vs-unknown").length === 0, null, { timeout: 5_000 });
        assert.equal(await page.getByTestId("phone-health-dot").getAttribute("title"), "Home PC · Online");

        // Drop SSE stream completely and let EventSource reconnect.
        fixture.dropAll();
        await page.getByTestId("phone-health-word").waitFor({ timeout: 5_000 });
        assert.ok(await page.locator(".vs-unknown").count() > 0);
        await page.waitForFunction(() => !document.querySelector('[data-testid="phone-health-word"]') && document.querySelectorAll(".vs-unknown").length === 0, null, { timeout: 8_000 });

        // Limits reachable in 2 taps from Home via ⋯ -> Usage · quota & stats.
        await page.getByTestId("phone-more").tap();
        await page.getByTestId("phone-usage-btn").tap();
        await page.getByTestId("usage-mock-limits").waitFor({ timeout: 10_000 });
        assert.equal(await page.locator(".usage-mock-segbar").count(), 1);
        await page.getByTestId("phone-usage-back").tap();

        // Trigger a new needs-you alert over SSE.
        const nextWithNeeds = structuredClone(baseAgents);
        nextWithNeeds[1].status = "idle";
        nextWithNeeds[1].labels = { ...nextWithNeeds[1].labels, "needs-you": "pick", "needs-you-reason": "Choose header style" };
        fixture.emit({ kind: "roster", agents: nextWithNeeds });

        const toast = page.getByTestId("pin-toast");
        await toast.waitFor({ timeout: 5_000 });
        assert.equal(await toast.getAttribute("data-actionable"), "true");
        const toastText = await toast.innerText();
        assert.match(toastText, /Choose header style/);

        // Geometry: sits above bottom tab bar, no horizontal overflow, >=44px tap targets.
        const geom = await page.evaluate(() => {
          const t = document.querySelector('[data-testid="pin-toast"]').getBoundingClientRect();
          const tabs = document.querySelector(".shell-v2-phone-tabs").getBoundingClientRect();
          const action = document.querySelector('[data-testid="pin-toast-action"]').getBoundingClientRect();
          const close = document.querySelector('[data-testid="pin-toast-dismiss"]').getBoundingClientRect();
          return {
            aboveTabs: t.bottom <= tabs.top + 1,
            fitsWidth: t.left >= 0 && t.right <= window.innerWidth + 1,
            actionH: Math.round(action.height),
            closeH: Math.round(close.height),
            closeW: Math.round(close.width),
          };
        });
        assert.equal(geom.aboveTabs, true, `toast overlaps bottom tabs: ${JSON.stringify(geom)}`);
        assert.equal(geom.fitsWidth, true, `toast overflows viewport width: ${JSON.stringify(geom)}`);
        assert.ok(geom.actionH >= 44 && geom.closeH >= 44 && geom.closeW >= 44, `toast tap target <44px: ${JSON.stringify(geom)}`);

        // Tapping toast opens Needs you tab and dismisses the toast.
        await page.getByTestId("pin-toast-action").tap();
        assert.equal(await page.locator("#shell-v2-phone-tab-needs").getAttribute("aria-selected"), "true");
        assert.equal(await page.getByTestId("pin-toast").count(), 0);

        // Dismiss button closes a toast without switching tabs.
        const nextWithError = structuredClone(nextWithNeeds);
        nextWithError[0].status = "error";
        nextWithError[0].lastError = "Turn failed";
        fixture.emit({ kind: "roster", agents: nextWithError });
        await toast.waitFor({ timeout: 5_000 });
        await page.getByTestId("pin-toast-dismiss").tap();
        assert.equal(await page.getByTestId("pin-toast").count(), 0);
        assert.equal(await page.locator("#shell-v2-phone-tab-needs").getAttribute("aria-selected"), "true");

        // Trigger a finished reply alert and tap to open the worker chat.
        const nextWithReply = structuredClone(nextWithError);
        nextWithReply[1].status = "idle";
        nextWithReply[1].labels = { team: "alpha", lane: "ui", role: "worker" };
        nextWithReply[1].requiresAttention = true;
        nextWithReply[1].attentionReason = "finished";
        fixture.emit({ kind: "roster", agents: nextWithReply });
        await toast.waitFor({ timeout: 5_000 });
        assert.match(await toast.innerText(), /finished/i);
        await page.getByTestId("pin-toast-action").tap();
        await page.getByTestId("phone-worker-head").waitFor({ timeout: 5_000 });
        assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true");

        // Switch to Overlord Chat ("Steer Overlord" composer) and raise a long-title alert toast.
        await page.locator("#shell-v2-phone-tab-chat").tap();
        const chatComposer = page.locator(".shell-v2-phone-chat-content .composer");
        await chatComposer.waitFor({ timeout: 5_000 });
        const longToastAgents = structuredClone(nextWithReply);
        longToastAgents[2].title = "alpha · ui · extremely long worker title that definitely wraps past two full lines on a narrow phone viewport";
        longToastAgents[2].labels = {
          ...longToastAgents[2].labels,
          "needs-you": "pick",
          "needs-you-reason": "Choose between a compact sticky bar, an inline card, or a collapsible banner for the status summary on mobile screens",
        };
        fixture.emit({ kind: "roster", agents: longToastAgents });
        await toast.waitFor({ timeout: 5_000 });

        const chatGeom = await page.evaluate(() => {
          const tEl = document.querySelector('[data-testid="pin-toast"]');
          const cEl = document.querySelector(".shell-v2-phone-chat-content .composer");
          const taEl = document.querySelector(".shell-v2-phone-chat-content .composer textarea");
          const msgEl = document.querySelector(".pin-toast-msg");
          const closeEl = document.querySelector('[data-testid="pin-toast-dismiss"]');
          const t = tEl.getBoundingClientRect();
          const c = cEl.getBoundingClientRect();
          const ta = taEl.getBoundingClientRect();
          const cl = closeEl.getBoundingClientRect();
          const ms = getComputedStyle(msgEl);
          const mr = msgEl.getBoundingClientRect();
          const lh = parseFloat(ms.lineHeight);
          return {
            toastTop: Math.round(t.top),
            toastBottom: Math.round(t.bottom),
            toastHeight: Math.round(t.height),
            composerTop: Math.round(c.top),
            composerBottom: Math.round(c.bottom),
            textareaTop: Math.round(ta.top),
            textareaBottom: Math.round(ta.bottom),
            closeH: Math.round(cl.height),
            closeW: Math.round(cl.width),
            closeTop: Math.round(cl.top),
            closeBottom: Math.round(cl.bottom),
            fitsWidth: t.left >= 0 && t.right <= window.innerWidth + 1,
            msgDisplay: ms.display,
            msgClamp: ms.webkitLineClamp,
            msgOverflow: ms.overflow,
            msgH: Math.round(mr.height),
            msgMaxH: Math.ceil(lh * 2 + 2),
            msgScrollH: msgEl.scrollHeight,
            msgClientH: msgEl.clientHeight,
            toastBottomVar: document.documentElement.style.getPropertyValue("--phone-toast-bottom"),
          };
        });
        console.log(`[${vp.width}x${vp.height}] chat toast/composer:`, JSON.stringify(chatGeom));
        assert.ok(chatGeom.toastTop >= 0, `toast clipped at top: ${JSON.stringify(chatGeom)}`);
        assert.ok(chatGeom.toastBottom <= chatGeom.composerTop, `toast overlaps composer: ${JSON.stringify(chatGeom)}`);
        assert.ok(chatGeom.toastBottom <= chatGeom.textareaTop, `toast overlaps textarea: ${JSON.stringify(chatGeom)}`);
        assert.equal(chatGeom.fitsWidth, true, `chat toast overflows viewport width: ${JSON.stringify(chatGeom)}`);
        assert.ok(["-webkit-box", "flow-root"].includes(chatGeom.msgDisplay), `title missing line-clamp box display: ${JSON.stringify(chatGeom)}`);
        assert.equal(chatGeom.msgClamp, "2", `title not clamped to 2 lines: ${JSON.stringify(chatGeom)}`);
        assert.equal(chatGeom.msgOverflow, "hidden", `title overflow not hidden: ${JSON.stringify(chatGeom)}`);
        assert.ok(chatGeom.msgH <= chatGeom.msgMaxH, `title height exceeds 2 lines: ${JSON.stringify(chatGeom)}`);
        assert.ok(chatGeom.msgScrollH > chatGeom.msgClientH, `long title did not actually clamp: ${JSON.stringify(chatGeom)}`);
        assert.ok(chatGeom.closeW >= 44 && chatGeom.closeH >= 44 && chatGeom.closeH <= 46, `close button should be capped at ~44px and >=44px target: ${JSON.stringify(chatGeom)}`);

        // Switching off Chat clears the lift so the toast returns right above the tab bar.
        await page.locator("#shell-v2-phone-tab-home").tap();
        await page.waitForFunction(() => !document.documentElement.style.getPropertyValue("--phone-toast-bottom"), null, { timeout: 5_000 });
        const homeGeom = await page.evaluate(() => {
          const t = document.querySelector('[data-testid="pin-toast"]').getBoundingClientRect();
          const tabs = document.querySelector(".shell-v2-phone-tabs").getBoundingClientRect();
          return { toastBottom: Math.round(t.bottom), tabsTop: Math.round(tabs.top), gap: Math.round(tabs.top - t.bottom) };
        });
        assert.ok(homeGeom.toastBottom <= homeGeom.tabsTop + 1 && homeGeom.gap <= 20, `toast did not return above tabs on Home: ${JSON.stringify(homeGeom)}`);
      } finally {
        await ctxDenied.close();
      }

      // 2. OS permission granted: fires Notification and MUST NOT double up with an in-app toast. Also verify badge hidden at 0 open items.
      decisions.current = [];
      const ctxGranted = await browser.newContext({ viewport: vp, hasTouch: true, isMobile: true, colorScheme: "dark" });
      try {
        await ctxGranted.addInitScript(initStorage("granted"));
        const page = await ctxGranted.newPage();
        await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
        await page.getByTestId("phone-cockpit").waitFor({ timeout: 15_000 });
        await page.waitForTimeout(300);

        assert.equal(await page.locator("#shell-v2-phone-tab-needs .shell-v2-decide-count").count(), 0, "Needs you badge hides when 0 open items");

        const nextWithNeeds = structuredClone(baseAgents);
        nextWithNeeds[1].status = "idle";
        nextWithNeeds[1].labels = { ...nextWithNeeds[1].labels, "needs-you": "pick", "needs-you-reason": "OS only alert" };
        fixture.emit({ kind: "roster", agents: nextWithNeeds });

        await page.waitForFunction(() => window.__osNotifs.length === 1, null, { timeout: 5_000 });
        const osNotifs = await page.evaluate(() => window.__osNotifs);
        assert.equal(osNotifs.length, 1);
        assert.equal(osNotifs[0].body, "OS only alert");
        assert.equal(await page.getByTestId("pin-toast").count(), 0, "must not double up in-app toast when OS notifications are granted");
      } finally {
        await ctxGranted.close();
      }
    });
  });
}
