import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import QRCode from "qrcode";
import { browserSkipReason, closeServer, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { buildLimitEntries, RESET_SINCE_TEXT, summarizeLimits } from "../src/usageLimitsLogic.ts";
import { boxLimitStale, providerBoxes, providerLimitText } from "../src/usageHelpers.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const CUSTOM_DIST = process.env.VS_TEST_DIST ? path.resolve(process.env.VS_TEST_DIST) : null;
const MIME = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".woff": "font/woff", ".svg": "image/svg+xml" };
async function serveDir(distDir) {
  const server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    let filePath = path.join(distDir, pathname === "/" ? "index.html" : pathname);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) filePath = path.join(distDir, "index.html");
    res.setHeader("content-type", MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream");
    fs.createReadStream(filePath).on("error", () => { res.statusCode = 404; res.end("Not found"); }).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}`, close: () => closeServer(server) };
}

const NOW = Date.parse("2026-12-25T13:30:00Z");

const lim = (provider, window, usedPct, resetsAt, checkedAt, extra = {}) => ({
  provider, window, usedPct, resetsAt, checkedAt, ...extra,
});
const provRow = (id, label, limits, status = "ok", statusDetail = "") => ({
  id, label, family: id, custom: false, status, statusDetail,
  limits, credits: [], subCaps: [], agents: { live: 0, byRole: {} },
  spendTodayUsd: 0, spend7dUsd: 0, spendUsd: 0, units: 0,
  costPerUnit: null, firstTryPassRate: null,
  reviews: { given: 0, received: 0 },
  failovers: { in: 0, out: 0, allCapped: 0, windowDays: 7 },
  readyTime: null,
});

test("usageLimitsLogic: true getUsageLimits() shape shows fresh bars", () => {
  const checkedAt = new Date(NOW - 60_000).toISOString();
  const payload = {
    costsPending: true,
    creditThresholdUsd: 10,
    providers: [
      provRow("claude", "Claude", [
        lim("claude", "5h", 95, new Date(NOW + 3540_000).toISOString(), checkedAt, { burnPctPerHour: 22 }),
        lim("claude", "weekly", 82, new Date(NOW + 3 * 86400_000).toISOString(), checkedAt),
      ]),
      provRow("codex", "Codex", [
        lim("codex", "5h", 48, new Date(NOW + 7200_000).toISOString(), checkedAt),
      ]),
    ],
  };
  const entries = buildLimitEntries(providerBoxes(payload.providers, NOW), NOW);
  assert.equal(entries.length, 3);
  assert.ok(entries.every((e) => e.hasFreshData && !e.staleReading));
  assert.equal(entries[0].providerLabel, "Claude");
  assert.equal(entries[0].leftText, "5% left");
  const summary = summarizeLimits(entries, NOW);
  assert.equal(summary.headline, "Claude runs out first");
});

test("usageLimitsLogic: stale readings preserve last known percentages and age", () => {
  const old = new Date(NOW - 7 * 3600_000).toISOString();
  const pastReset = new Date(NOW - 3600_000).toISOString();
  const rows = [
    provRow("claude", "Claude", [
      lim("claude", "5h", 95, pastReset, old),
      lim("claude", "weekly", 82, pastReset, old),
    ], "stale", "no limit reading in the last 5h"),
    provRow("codex", "Codex", [
      lim("codex", "5h", 48, pastReset, old),
    ], "stale", "no limit reading in the last 5h"),
  ];
  const entries = buildLimitEntries(providerBoxes(rows, NOW), NOW);
  assert.equal(entries.length, 3);
  assert.ok(entries.every((e) => !e.hasFreshData && e.staleReading === true));
  const claude5h = entries.find((e) => e.providerId === "claude" && e.windowLabel === "5-hour");
  assert.ok(claude5h);
  assert.equal(claude5h.leftPct, 5);
  assert.equal(claude5h.leftText, "5% left");
  assert.equal(claude5h.ageText, "7h ago");
  assert.match(claude5h.note, /7h ago/);
  assert.ok(entries.every((e) => e.tone === "warn"), "old readings must use warn tone");

  const summary = summarizeLimits(entries, NOW);
  assert.equal(summary.headline, "Limit readings are old");
  assert.match(summary.detail, /Claude 5-hour was 5% left \(7h ago\)/);
});

test("usageLimitsLogic: capped old reading uses warn tone and missing checkedAt says Last known · age unknown", () => {
  const pastReset = new Date(NOW - 3600_000).toISOString();
  const old = new Date(NOW - 7 * 3600_000).toISOString();
  const rows = [
    provRow("claude", "Claude", [
      lim("claude", "5h", 100, pastReset, old),
      lim("claude", "weekly", 82, pastReset, old),
    ], "stale", "no limit reading in the last 5h"),
  ];
  const entries = buildLimitEntries(providerBoxes(rows, NOW), NOW);
  const c5 = entries.find((e) => e.windowLabel === "5-hour");
  assert.ok(c5);
  assert.equal(c5.tone, "warn");
  assert.equal(c5.staleReading, true);

  // Missing or unparsable checkedAt is treated as stale (unknown age), never fresh.
  assert.equal(boxLimitStale({ window: "5h", checkedAt: null, resetsAt: new Date(NOW + 3600_000).toISOString() }, NOW), true);
  assert.equal(boxLimitStale({ window: "5h", checkedAt: undefined, resetsAt: new Date(NOW + 3600_000).toISOString() }, NOW), true);
  assert.equal(boxLimitStale({ window: "5h", checkedAt: "not-a-date", resetsAt: new Date(NOW + 3600_000).toISOString() }, NOW), true);
  assert.equal(
    providerLimitText({ limits: [{ provider: "claude", window: "5h", usedPct: 100, checkedAt: null }] }, NOW),
    "0% left · 5h · age unknown",
  );
  const unknownRows = [
    provRow("claude", "Claude", [
      lim("claude", "5h", 100, pastReset, null),
      lim("claude", "weekly", 82, new Date(NOW + 3 * 86400_000).toISOString(), null),
    ]),
    provRow("codex", "Codex", [
      lim("codex", "5h", 48, new Date(NOW + 3600_000).toISOString(), null),
    ]),
  ];
  const unknownEntries = buildLimitEntries(providerBoxes(unknownRows, NOW), NOW);
  assert.equal(unknownEntries.length, 3);
  assert.ok(unknownEntries.every((e) => !e.hasFreshData && e.staleReading === true && e.tone === "warn"));
  assert.ok(unknownEntries.every((e) => e.note === "Last known · age unknown"));
  const unknownSummary = summarizeLimits(unknownEntries, NOW);
  assert.equal(unknownSummary.headline, "Last known, age unknown");
  assert.equal(unknownSummary.tone, "warn");
  assert.match(unknownSummary.detail, /age unknown/);
});

test("usageLimitsLogic: truly empty readings still report no fresh limit data yet", () => {
  const entries = buildLimitEntries(providerBoxes([provRow("claude", "Claude", [])], NOW), NOW);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].hasFreshData, false);
  assert.equal(entries[0].staleReading, undefined);
  assert.equal(summarizeLimits(entries, NOW).headline, "No fresh limit data yet");
});

const REGISTRY = {
  folders: [],
  teams: [
    { id: "alpha", name: "Alpha Game", color: "#8b5cf6", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "bugs", name: "Bugs", code: "bug", kind: "bug", bug: true }, { id: "ui", name: "Interface", code: "ui" }] },
    { id: "beta", name: "VibeSquad", color: "#3b82f6", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "bugs", name: "Bugs", code: "bug", kind: "bug", bug: true }, { id: "android", name: "Android", code: "and" }] },
  ],
};

function makeFixtures(now) {
  const agents = [
    { id: "lead-alpha", title: "Alpha Overlord", status: "running", provider: "claude", model: "claude-opus-4-6", cwd: "/ws/alpha", updatedAt: new Date(now - 20_000).toISOString(), labels: { team: "alpha", lane: "hub", role: "lead", profile: "claude-opus" } },
    { id: "worker-alpha-2", title: "alpha · ui · menu fix", status: "idle", provider: "codex", cwd: "/ws/alpha", updatedAt: new Date(now - 180_000).toISOString(), labels: { team: "alpha", lane: "ui", role: "worker", "needs-you": "pick", "needs-you-reason": "Which layout?" } },
    { id: "lead-beta", title: "VibeSquad Overlord", status: "idle", provider: "claude", model: "claude-opus-4-6", cwd: "/ws/beta", updatedAt: new Date(now - 300_000).toISOString(), labels: { team: "beta", lane: "hub", role: "lead", profile: "claude-opus" } },
  ];
  const decisions = [
    { id: "ny-00000000000000001001", kind: "pick", source: "log", ask: "Which Android bottom tab should show Timeline?", decides: "Sets whether Timeline gets its own bottom tab or lives inside Home.", lean: "Dedicated Timeline tab", alts: ["Inside Home", "Inside Projects"], squad: "alpha", lane: "ui", ts: now - 180_000, structured: true, asker: { id: "lead-alpha", title: "Alpha Overlord" } },
    { id: "ny-00000000000000001002", kind: "yesno", source: "log", ask: "Keep the old look reachable in Settings?", decides: "Controls whether the rollback switch stays visible.", lean: "Yes, keep it", squad: "beta", lane: "android", ts: now - 120_000, structured: true, asker: { id: "lead-beta", title: "VibeSquad Overlord" } },
    { id: "ny-00000000000000001003", kind: "pick", source: "log", ask: "Should the phone Undo bar stay at the bottom while scrolling?", decides: "Keeps Undo reachable during the 5-second send window.", lean: "Sticky at bottom", alts: ["Top of screen"], squad: "alpha", lane: "ui", ts: now - 60_000, structured: true, asker: { id: "lead-alpha", title: "Alpha Overlord" } },
  ];
  const freshAt = new Date(now - 60_000).toISOString();
  const staleAt = new Date(now - 7 * 3600_000).toISOString();
  const freshLimits = {
    costsPending: true,
    creditThresholdUsd: 10,
    providers: [
      provRow("claude", "Claude", [
        lim("claude", "5h", 95, new Date(now + 3540_000).toISOString(), freshAt),
        lim("claude", "weekly", 82, new Date(now + 3 * 86400_000).toISOString(), freshAt),
      ]),
      provRow("codex", "Codex", [
        lim("codex", "5h", 48, new Date(now + 7200_000).toISOString(), freshAt),
      ]),
    ],
  };
  const staleLimits = {
    costsPending: true,
    creditThresholdUsd: 10,
    providers: [
      provRow("claude", "Claude", [
        lim("claude", "5h", 100, new Date(now - 3600_000).toISOString(), staleAt),
        lim("claude", "weekly", 82, new Date(now - 3600_000).toISOString(), staleAt),
      ], "stale", "no limit reading in the last 5h"),
      provRow("codex", "Codex", [
        lim("codex", "5h", 48, new Date(now - 3600_000).toISOString(), staleAt),
      ], "stale", "no limit reading in the last 5h"),
    ],
  };
  return { agents, decisions, freshLimits, staleLimits };
}

async function mountRoutes(page, { agents, decisions, limitsPayload, postedAnswers, now, qrSvg, includeQuotaAlert = false }) {
  // Fake pairing token fixture (0.5 B1 gitleaks gate).
  const pairUrl = "https://100.64.0.10:4180/pair?code=123456&host=very-long-meshnet-host-name.internal.example.test&token=abcdef1234567890"; // gitleaks:allow
  const browserLink = "https://relay.example.test/pair?code=123456&host=very-long-desktop-relay-host.example.test&from=phone&session=xyz987654321";
  const alerts = includeQuotaAlert ? [{ provider: "claude", window: "5h", usedPct: 95, resetsAt: new Date(now + 3540_000).toISOString() }] : [];
  await page.route("**/api/teams", (r) => r.fulfill({ json: REGISTRY }));
  await page.route("**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner", hostLabel: "Fixture PC", headless: false, relay: { running: true, connected: true } } }));
  await page.route("**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } }));
  await page.route("**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } }));
  await page.route("**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } }));
  await page.route("**/__vibesquad/providers/usage-limits*", (r) => r.fulfill({ json: limitsPayload }));
  await page.route("**/__vibesquad/providers/usage*", (r) => r.fulfill({ json: { ok: true, limits: limitsPayload.providers.flatMap((p) => p.limits), providers: limitsPayload.providers, creditThresholdUsd: 10, lanes: [], byRole: [], quotaAlerts: alerts } }));
  await page.route("**/__vibesquad/providers/quota-alerts*", (r) => r.fulfill({ json: { quotaAlerts: alerts, tripwireAlerts: [] } }));
  await page.route("**/__vibesquad/decisions/answer", async (r) => {
    const body = r.request().postDataJSON();
    postedAnswers.push(body);
    return r.fulfill({ json: { ok: true, results: (body.answers || []).map((a) => ({ id: a.id, status: "delivered", choice: a.choice, summary: a.choice })) } });
  });
  await page.route("**/__vibesquad/decisions*", (r) => r.fulfill({ json: { ok: true, items: decisions, count: decisions.length, agentsOk: true } }));
  await page.route("**/__vibesquad/proposals/**", (r) => r.fulfill({ json: { ok: true, items: [], stages: {} } }));
  await page.route("**/__vibesquad/scheduler/**", (r) => r.fulfill({ json: { ok: true, projects: {}, work: [] } }));
  await page.route("**/__vibesquad/devices*", (r) => r.fulfill({ json: { ok: true, devices: [{ id: "dev-1", name: "Pixel 8", role: "owner", pairedAt: new Date(now - 86400_000).toISOString(), lastSeenAt: new Date(now - 30_000).toISOString() }] } }));
  await page.route("**/__vibesquad/pair/pending", (r) => r.fulfill({ json: { ok: true, pending: [] } }));
  await page.route("**/__vibesquad/pair/start", (r) => r.fulfill({ json: { code: "123456", pairUrl, pairIpUrl: pairUrl, qrSvg, qrSvgIp: qrSvg, expiresAt: now + 300_000, requiresApproval: true, relay: { link: browserLink, browserLink } } }));
  await page.route(/\/__vibesquad\/(log|inbox|storybook|settings|return|timeline-promises)/, (r) => r.fulfill({ json: { ok: true, cards: [], settings: {}, projects: [], promises: [] } }));
  await page.route(/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: [], hasOlder: false } }));
  void agents;
}

test("phone browser: Needs you undo (real taps + late-timer undo), queue layout, window buttons, limits, and pairing layout", { skip }, async (t) => {
  const now = Date.now();
  const { agents, decisions, freshLimits, staleLimits } = makeFixtures(now);
  const qrSvg = await QRCode.toString("https://100.64.0.10:4180/pair?code=123456", { type: "svg", margin: 1, width: 220 });
  const esStub = `window.EventSource = class { constructor(){this.readyState=1;setTimeout(()=>{this.onopen?.();this.onmessage?.({data:JSON.stringify({kind:"connected"})});this.onmessage?.({data:JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})});},20);} close(){this.readyState=2;} };`;
  const initStorage = `localStorage.setItem("vs.skin","final-mock");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.team","alpha");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark","app.vibe":"boring"}));${esStub}`;

  // withBrowserSession starts workTimeoutMs after slot acquisition so queue waits never consume the test budget (idea-4522 / idea-4688).
  const sessionOpts = {
    signal: t.signal,
    workTimeoutMs: 120_000,
    chromium: pw.chromium,
    exe,
    ...(CUSTOM_DIST ? { ensure: async () => {}, serve: () => serveDir(CUSTOM_DIST) } : {}),
  };
  await withBrowserSession(sessionOpts, async ({ browser, baseUrl }) => {
    for (const vp of [{ width: 390, height: 844 }, { width: 360, height: 640 }]) {
      const postedAnswers = [];
      const ctx = await browser.newContext({ viewport: vp, hasTouch: true, isMobile: true, colorScheme: "dark" });
      try {
        await ctx.addInitScript(initStorage);
        const page = await ctx.newPage();
        await mountRoutes(page, { agents, decisions, limitsPayload: freshLimits, postedAnswers, now, qrSvg });
        await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
        await page.getByTestId("phone-cockpit").waitFor({ timeout: 15_000 });
        const initialSheetHrefs = await page.evaluate(() => [...document.querySelectorAll('link[rel="stylesheet"]')].map((l) => l.getAttribute("href") || ""));
        await page.locator("#shell-v2-phone-tab-needs").tap();
        await page.getByTestId("decide-mock-queue").waitFor({ timeout: 10_000 });

        // Regression guard: Decide styles must be bundled up front so phones never flash fake window buttons or unstyled layout.
        const flashCheck = await page.evaluate((before) => {
          const beforeSet = new Set(before);
          const links = [...document.querySelectorAll('link[rel="stylesheet"]')];
          const lateDecideSheet = links
            .map((l) => ({ href: l.getAttribute("href") || "", loaded: Boolean(l.sheet) }))
            .find((l) => !beforeSet.has(l.href) && l.href.includes("boringDecideMock")) ?? null;
          const winBtns = document.querySelector(".bdd-mock-ramp .mock-win-btns");
          const winBtnsVisible = winBtns ? getComputedStyle(winBtns).display !== "none" && winBtns.getBoundingClientRect().width > 0 : false;
          const hasDecideHideRule = (() => {
            const visit = (rules) => {
              for (const r of rules) {
                if (r.selectorText?.includes(".bdd-mock-ramp") && r.selectorText?.includes(".mock-win-btns") && r.style?.display === "none") return true;
                if (r.cssRules && visit(r.cssRules)) return true;
              }
              return false;
            };
            for (const sheet of document.styleSheets) {
              try { if (sheet.cssRules && visit(sheet.cssRules)) return true; } catch {}
            }
            return false;
          })();
          return { lateDecideSheet, winBtnsVisible, hasDecideHideRule };
        }, initialSheetHrefs);
        assert.equal(flashCheck.lateDecideSheet, null, `${vp.width}x${vp.height} Decide CSS must not be lazy-loaded after tapping Needs`);
        assert.equal(flashCheck.hasDecideHideRule, true, `${vp.width}x${vp.height} Decide hide rule for fake window buttons must already be loaded on first render`);
        assert.equal(flashCheck.winBtnsVisible, false, `${vp.width}x${vp.height} fake window buttons flashed visible on first render`);

        // Wait until all stylesheets and the Decide stylesheet rule are applied before measuring layout.
        await page.waitForFunction(() => {
          if (![...document.querySelectorAll('link[rel="stylesheet"]')].every((l) => Boolean(l.sheet))) return false;
          const visit = (rules) => {
            for (const r of rules) {
              if (r.selectorText?.includes(".bdd-mock-ramp") && r.selectorText?.includes(".mock-win-btns") && r.style?.display === "none") return true;
              if (r.cssRules && visit(r.cssRules)) return true;
            }
            return false;
          };
          for (const sheet of document.styleSheets) {
            try { if (sheet.cssRules && visit(sheet.cssRules)) return true; } catch {}
          }
          return false;
        }, { timeout: 5_000 });

        // Fix 2 & 3: queue not covered by question card, fake window buttons hidden, single scroll, 44px hit areas
        const initial = await page.evaluate(() => {
          const queue = document.querySelector(".bdd-mock-queue");
          const waitingEl = [...document.querySelectorAll(".bdd-mock-q-group")].find((el) => el.textContent?.includes("Agents waiting"));
          const waitingItem = waitingEl?.querySelector("button, .bdd-mock-q-row");
          const focusEl = document.querySelector(".bdd-mock-focus");
          const winBtns = document.querySelector(".bdd-mock-ramp .mock-win-btns");
          const wRect = waitingItem?.getBoundingClientRect();
          const fRect = focusEl?.getBoundingClientRect();
          const h = (sel) => Math.round(document.querySelector(sel)?.getBoundingClientRect().height ?? 0);
          return {
            queueMaxHeight: queue ? getComputedStyle(queue).maxHeight : null,
            queueOverflowY: queue ? getComputedStyle(queue).overflowY : null,
            focusOverflowY: focusEl ? getComputedStyle(focusEl).overflowY : null,
            waitingCovered: Boolean(wRect && fRect && wRect.bottom > fRect.top + 1),
            winBtnsVisible: winBtns ? getComputedStyle(winBtns).display !== "none" && winBtns.getBoundingClientRect().width > 0 : false,
            goAllH: h('[data-testid="decide-mock-go-all-picks"]'),
            refreshH: h('[data-testid="boring-decision-refresh"]'),
            questionsJumpH: h('[data-testid="decide-mock-questions-jump"]'),
            agentsJumpH: h('[data-testid="decide-mock-agents-waiting-jump"]'),
            dismissH: h('[data-testid="boring-decision-dismiss-ny-00000000000000001001"]'),
            qRowHeights: [...document.querySelectorAll('[data-testid^="decide-mock-q-ny-"]')].map((el) => Math.round(el.getBoundingClientRect().height)),
          };
        });
        assert.equal(initial.queueMaxHeight, "none", `${vp.width}x${vp.height} queue max-height`);
        assert.equal(initial.queueOverflowY, "visible", `${vp.width}x${vp.height} queue must not create nested scroll`);
        assert.equal(initial.focusOverflowY, "visible", `${vp.width}x${vp.height} focus must not create nested scroll`);
        assert.equal(initial.waitingCovered, false, `${vp.width}x${vp.height} Agents waiting covered by focus card`);
        assert.equal(initial.winBtnsVisible, false, `${vp.width}x${vp.height} fake window buttons visible`);
        for (const [k, v] of [["goAllH", initial.goAllH], ["refreshH", initial.refreshH], ["questionsJumpH", initial.questionsJumpH], ["agentsJumpH", initial.agentsJumpH], ["dismissH", initial.dismissH]]) {
          assert.ok(v >= 44, `${vp.width}x${vp.height} ${k}=${v}px (< 44px)`);
        }
        assert.ok(initial.qRowHeights.length >= 3, `${vp.width}x${vp.height} expected unanswered queue rows`);
        for (const qh of initial.qRowHeights) {
          assert.ok(qh >= 44, `${vp.width}x${vp.height} unanswered queue row height=${qh}px (< 44px)`);
        }

        // Fix 1a: After "Go with all 3 picks", all 3 row "↶ Undo" buttons sit INSIDE the viewport without scrolling
        await page.getByRole("button", { name: /Go with all/i }).tap();
        await page.getByTestId("boring-decision-undo-btn").waitFor({ timeout: 5_000 });
        const barUndoLabel = (await page.getByTestId("boring-decision-undo-btn").innerText()).trim();
        const cardUndoBtn = page.getByTestId("decide-mock-undo-ny-00000000000000001001");
        const cardUndoLabel = (await cardUndoBtn.innerText()).trim();
        const cardUndoAria = (await cardUndoBtn.getAttribute("aria-label")) ?? "";
        assert.equal(barUndoLabel, "Undo all 3", "main Undo must say Undo all 3");
        assert.equal(cardUndoLabel, "Undo this", "single Undo label must be shortened to Undo this");
        assert.match(cardUndoAria, /Which Android bottom tab should show Timeline\?/, "full question must stay in aria-label");

        const rowUndoRects = await page.evaluate((ids) => ids.map((id) => {
          const el = document.querySelector(`[data-testid="decide-mock-q-undo-${id}"]`);
          if (!el) return { id, missing: true };
          const r = el.getBoundingClientRect();
          return { id, top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height), width: Math.round(r.width) };
        }), decisions.map((d) => d.id));
        for (const rr of rowUndoRects) {
          assert.equal(Boolean(rr.missing), false, `${vp.width}x${vp.height} row undo missing for ${rr.id}`);
          assert.ok(rr.top >= 0 && rr.bottom <= vp.height, `${vp.width}x${vp.height} row undo offscreen for ${rr.id}: top=${rr.top} bottom=${rr.bottom} vp=${vp.height}`);
          assert.ok(rr.height >= 44, `${vp.width}x${vp.height} row undo height=${rr.height}px (< 44px)`);
        }

        // Fix 1b: Tapping main "Undo all 3" just before the 5s timer ends sends NOTHING
        await page.waitForTimeout(4_650);
        await page.getByTestId("boring-decision-undo-btn").tap();
        await page.waitForTimeout(1_200);
        assert.equal(postedAnswers.length, 0, "Undo all right before timer end must send nothing");

        // Fix 1c: Real tap on row "↶ Undo" for ONE of three cancels only that question and sends the other two
        await page.getByRole("button", { name: /Go with all/i }).tap();
        await page.getByTestId("decide-mock-q-undo-ny-00000000000000001002").waitFor({ timeout: 5_000 });
        await page.getByTestId("decide-mock-q-undo-ny-00000000000000001002").tap();
        await page.waitForTimeout(5_600);
        assert.equal(postedAnswers.length, 1, "remaining two answers should be sent once");
        assert.deepEqual(
          postedAnswers[0].answers.map((a) => a.id).sort(),
          ["ny-00000000000000001001", "ny-00000000000000001003"],
          "undone question ny-1002 must never be POSTed; only the other two are sent",
        );

        // Fix 4 (fresh true shape): bars render with 5% left
        await page.getByTestId("phone-more").tap();
        await page.getByTestId("phone-usage-btn").tap();
        await page.getByTestId("usage-mock-limits").waitFor({ timeout: 10_000 });
        const freshCheck = await page.evaluate(() => {
          const h = (sel) => Math.round(document.querySelector(sel)?.getBoundingClientRect().height ?? 0);
          return {
            bars: document.querySelectorAll(".usage-mock-segbar").length,
            text: document.querySelector('[data-testid="phone-usage-view"]')?.innerText || "",
            periodH: h('[data-testid="usage-mock-period"]'),
            setCapH: h('[data-testid="usage-mock-set-cap"]'),
            routingH: h('[data-testid="usage-mock-routing"]'),
            moreH: h('[data-testid="usage-mock-more"]'),
            shiftH: h('[data-testid="usage-mock-shift-btn"]'),
          };
        });
        assert.equal(freshCheck.bars, 3);
        assert.ok(freshCheck.text.includes("5% left"));
        assert.ok(!freshCheck.text.includes("No fresh limit data yet"));
        for (const [k, v] of [["periodH", freshCheck.periodH], ["setCapH", freshCheck.setCapH], ["routingH", freshCheck.routingH], ["moreH", freshCheck.moreH], ["shiftH", freshCheck.shiftH]]) {
          assert.ok(v >= 44, `${vp.width}x${vp.height} limits ${k}=${v}px (< 44px)`);
        }

        // Fix 5 (pairing sheet layout): role buttons unclipped, long links wrap fully (no ellipsis clip), Copy button per link
        await page.getByTestId("phone-usage-back").tap();
        await page.getByTestId("phone-more").tap();
        await page.getByTestId("phone-pair-open").tap();
        await page.getByTestId("phone-pair-mint").scrollIntoViewIfNeeded();
        await page.getByTestId("phone-pair-mint").tap();
        await page.getByTestId("phone-pair-code-card").waitFor({ timeout: 5_000 });
        const pairCheck = await page.evaluate(() => {
          const sheet = document.querySelector('[data-testid="phone-pair-sheet"]');
          const sRect = sheet.getBoundingClientRect();
          const tester = document.querySelector('[data-testid="phone-pair-role-tester"]').getBoundingClientRect();
          const card = document.querySelector('[data-testid="phone-pair-code-card"]').getBoundingClientRect();
          const linkEl = document.querySelector('[data-testid="phone-pair-link"]');
          const bLinkEl = document.querySelector('[data-testid="phone-pair-browser-link"]');
          const link = linkEl.getBoundingClientRect();
          const bLink = bLinkEl.getBoundingClientRect();
          const browserCopyBtn = document.querySelector('[data-testid="phone-pair-browser-copy"]');
          const localCopyBtn = linkEl.parentElement?.querySelector("button");
          return {
            testerClipped: tester.right > sRect.right + 1,
            cardClipped: card.right > sRect.right + 1,
            linkWidth: Math.round(link.width),
            browserLinkWidth: Math.round(bLink.width),
            linkWhiteSpace: getComputedStyle(linkEl).whiteSpace,
            bLinkWhiteSpace: getComputedStyle(bLinkEl).whiteSpace,
            linkOverflowX: linkEl.scrollWidth > linkEl.clientWidth + 2,
            bLinkOverflowX: bLinkEl.scrollWidth > bLinkEl.clientWidth + 2,
            hasBrowserCopy: Boolean(browserCopyBtn),
            hasLocalCopy: Boolean(localCopyBtn),
            sheetOverflow: sheet.scrollWidth > sheet.clientWidth + 1,
          };
        });
        assert.equal(pairCheck.testerClipped, false, `${vp.width}x${vp.height} role button clipped`);
        assert.equal(pairCheck.cardClipped, false, `${vp.width}x${vp.height} code card clipped`);
        assert.ok(pairCheck.linkWidth >= 100, `${vp.width}x${vp.height} linkWidth=${pairCheck.linkWidth}`);
        assert.ok(pairCheck.browserLinkWidth >= 100, `${vp.width}x${vp.height} browserLinkWidth=${pairCheck.browserLinkWidth}`);
        assert.equal(pairCheck.linkWhiteSpace, "normal", `${vp.width}x${vp.height} link must wrap`);
        assert.equal(pairCheck.bLinkWhiteSpace, "normal", `${vp.width}x${vp.height} browser link must wrap`);
        assert.equal(pairCheck.linkOverflowX, false, `${vp.width}x${vp.height} link overflows horizontally`);
        assert.equal(pairCheck.bLinkOverflowX, false, `${vp.width}x${vp.height} browser link overflows horizontally`);
        assert.equal(pairCheck.hasBrowserCopy, true, "relay browser link must have Copy button");
        assert.equal(pairCheck.hasLocalCopy, true, "local link must have Copy button");
        assert.equal(pairCheck.sheetOverflow, false, `${vp.width}x${vp.height} pair sheet horizontal overflow`);
      } finally {
        await ctx.close();
      }

      // Fix 4 (stale readings): last known numbers + bars + age shown, warn tone (never red), age-unknown wording
      const ctxStale = await browser.newContext({ viewport: vp, hasTouch: true, isMobile: true, colorScheme: "dark" });
      try {
        await ctxStale.addInitScript(initStorage);
        const page = await ctxStale.newPage();
        await mountRoutes(page, { agents, decisions: [], limitsPayload: staleLimits, postedAnswers: [], now, qrSvg });
        await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
        await page.getByTestId("phone-cockpit").waitFor({ timeout: 15_000 });
        await page.getByTestId("phone-more").tap();
        await page.getByTestId("phone-usage-btn").tap();
        await page.getByTestId("usage-mock-limits").waitFor({ timeout: 10_000 });
        const staleCheck = await page.evaluate(() => ({
          bars: document.querySelectorAll(".usage-mock-segbar").length,
          staleRows: document.querySelectorAll(".usage-mock-limit-row.is-stale").length,
          redRows: document.querySelectorAll(".usage-mock-limit-row.is-stale.is-low").length,
          warnRows: document.querySelectorAll(".usage-mock-limit-row.is-stale.is-warn").length,
          headline: document.querySelector(".usage-mock-banner-title")?.textContent?.trim() ?? "",
          resetNote: document.querySelector('[data-testid="usage-mock-reset-note"]')?.textContent?.trim() ?? "",
          text: document.querySelector('[data-testid="phone-usage-view"]')?.innerText || "",
        }));
        assert.equal(staleCheck.bars, 3);
        assert.equal(staleCheck.staleRows, 3);
        assert.equal(staleCheck.redRows, 0, "capped stale reading must not show red/is-low");
        assert.equal(staleCheck.warnRows, 3, "stale readings must use warn tone");
        assert.equal(staleCheck.headline, "Limit readings are old");
        assert.match(staleCheck.resetNote, /Old readings have reset since/i);
        assert.equal(staleCheck.text.split(RESET_SINCE_TEXT).length - 1, 0, "repeated reset sentence must be consolidated");
        assert.match(staleCheck.text, /7h(?:\s+\d+m)? ago/);
        assert.ok(!staleCheck.text.includes("read age unknown"));
        assert.ok(!staleCheck.text.includes("No fresh limit data yet"));
      } finally {
        await ctxStale.close();
      }

      // Fix 4b (unknown-age readings, checkedAt: null): warn tone, never "As of", never "Claude is used up", says "Last known, age unknown"
      const unknownLimits = {
        costsPending: true,
        creditThresholdUsd: 10,
        providers: [
          provRow("claude", "Claude", [
            lim("claude", "5h", 100, new Date(now - 3600_000).toISOString(), null),
            lim("claude", "weekly", 82, new Date(now + 3 * 86400_000).toISOString(), null),
          ]),
          provRow("codex", "Codex", [
            lim("codex", "5h", 48, new Date(now + 3600_000).toISOString(), null),
          ]),
        ],
      };
      const ctxUnknown = await browser.newContext({ viewport: vp, hasTouch: true, isMobile: true, colorScheme: "dark" });
      try {
        await ctxUnknown.addInitScript(initStorage);
        const page = await ctxUnknown.newPage();
        await mountRoutes(page, { agents, decisions: [], limitsPayload: unknownLimits, postedAnswers: [], now, qrSvg });
        await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
        await page.getByTestId("phone-cockpit").waitFor({ timeout: 15_000 });
        await page.getByTestId("phone-more").tap();
        await page.getByTestId("phone-usage-btn").tap();
        await page.getByTestId("usage-mock-limits").waitFor({ timeout: 10_000 });
        const unknownCheck = await page.evaluate(() => ({
          bars: document.querySelectorAll(".usage-mock-segbar").length,
          staleRows: document.querySelectorAll(".usage-mock-limit-row.is-stale").length,
          redRows: document.querySelectorAll(".usage-mock-limit-row.is-stale.is-low").length,
          warnRows: document.querySelectorAll(".usage-mock-limit-row.is-stale.is-warn").length,
          headline: document.querySelector(".usage-mock-banner-title")?.textContent?.trim() ?? "",
          toolbarNote: document.querySelector('[data-testid="usage-mock-toolbar-note"]')?.textContent?.trim() ?? "",
          text: document.querySelector('[data-testid="phone-usage-view"]')?.innerText || "",
        }));
        assert.equal(unknownCheck.bars, 3);
        assert.equal(unknownCheck.staleRows, 3);
        assert.equal(unknownCheck.redRows, 0, "unknown-age 100% reading must not show red/is-low");
        assert.equal(unknownCheck.warnRows, 3, "unknown-age readings must use warn tone");
        assert.equal(unknownCheck.headline, "Last known, age unknown");
        assert.equal(unknownCheck.toolbarNote, "Last known, age unknown");
        assert.ok(!unknownCheck.text.includes("As of "), "must never print current time as age");
        assert.ok(!unknownCheck.text.includes("Claude is used up"), "must never present unknown-age 100% as live");
        assert.ok(unknownCheck.text.includes("Last known · age unknown"));
      } finally {
        await ctxUnknown.close();
      }

      // Mixed fresh + unknown-age weekly on same provider: old weekly stays visible in amber below, toolbar names it
      const mixedLimits = {
        costsPending: true,
        creditThresholdUsd: 10,
        providers: [
          provRow("claude", "Claude", [
            lim("claude", "5h", 40, new Date(now + 3600_000).toISOString(), new Date(now - 60_000).toISOString()),
            lim("claude", "weekly", 82, new Date(now + 3 * 86400_000).toISOString(), null),
          ]),
          provRow("codex", "Codex", [
            lim("codex", "5h", 25, new Date(now + 7200_000).toISOString(), new Date(now - 60_000).toISOString()),
          ]),
        ],
      };
      const ctxMixed = await browser.newContext({ viewport: vp, hasTouch: true, isMobile: true, colorScheme: "dark" });
      try {
        await ctxMixed.addInitScript(initStorage);
        const page = await ctxMixed.newPage();
        await mountRoutes(page, { agents, decisions: [], limitsPayload: mixedLimits, postedAnswers: [], now, qrSvg });
        await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
        await page.getByTestId("phone-cockpit").waitFor({ timeout: 15_000 });
        await page.getByTestId("phone-more").tap();
        await page.getByTestId("phone-usage-btn").tap();
        await page.getByTestId("usage-mock-limits").waitFor({ timeout: 10_000 });
        const mixedCheck = await page.evaluate(() => {
          const probe = document.createElement("span");
          probe.style.display = "none";
          document.body.appendChild(probe);
          const resolveColor = (expr) => {
            probe.style.color = expr;
            return getComputedStyle(probe).color;
          };
          const tokens = {
            amber: resolveColor("var(--amber)"),
            amberT: resolveColor("var(--amber-t)"),
            mintT: resolveColor("var(--mint-t)"),
            muted: resolveColor("var(--muted)"),
          };
          probe.remove();
          return {
            tokens,
            rows: [...document.querySelectorAll(".usage-mock-limit-row")].map((el) => {
              const pct = el.querySelector(".usage-mock-limit-pct");
              const filled = el.querySelector(".usage-mock-seg.is-filled");
              return {
                provider: el.getAttribute("data-provider"),
                fresh: el.getAttribute("data-has-data"),
                stale: el.getAttribute("data-stale"),
                warn: el.classList.contains("is-warn"),
                pctColor: pct ? getComputedStyle(pct).color : "",
                barColor: filled ? getComputedStyle(filled).backgroundColor : "",
                text: el.textContent ?? "",
              };
            }),
            toolbarNote: document.querySelector('[data-testid="usage-mock-toolbar-note"]')?.textContent?.trim() ?? "",
            overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          };
        });
        assert.equal(mixedCheck.rows.length, 3);
        assert.equal(mixedCheck.rows[0].provider, "claude");
        assert.equal(mixedCheck.rows[0].fresh, "true");
        assert.equal(mixedCheck.rows[0].pctColor, mixedCheck.tokens.mintT, "fresh ok row value color must stay --mint-t");
        assert.notEqual(mixedCheck.rows[0].pctColor, mixedCheck.tokens.amberT);
        assert.equal(mixedCheck.rows[2].provider, "claude");
        assert.equal(mixedCheck.rows[2].stale, "true");
        assert.equal(mixedCheck.rows[2].warn, true);
        assert.equal(mixedCheck.rows[2].pctColor, mixedCheck.tokens.amberT, "stale row value color must use --amber-t");
        assert.equal(mixedCheck.rows[2].pctColor, mixedCheck.rows[2].barColor, "stale row value color must match its amber bar");
        assert.notEqual(mixedCheck.rows[2].pctColor, mixedCheck.tokens.muted, "stale row value color must not be muted lavender");
        assert.match(mixedCheck.rows[2].text, /weekly.*18% left.*Last known · age unknown/);
        assert.equal(mixedCheck.toolbarNote, "Old: Claude weekly (age unknown)");
        assert.equal(mixedCheck.overflow, false, `unexpected horizontal overflow at ${vp.width}x${vp.height}`);
      } finally {
        await ctxMixed.close();
      }
    }

    // 4-question cap + bottom bar "Undo one ▾" picker on 360x640 phone
    const fourDecisions = [
      ...decisions,
      { id: "ny-00000000000000001004", kind: "pick", source: "log", ask: "Fourth question hidden behind Show more?", decides: "Tests the bottom-bar Undo one picker.", lean: "Keep capped", alts: ["Show all"], squad: "beta", lane: "android", ts: now - 30_000, structured: true, asker: { id: "lead-beta", title: "VibeSquad Overlord" } },
    ];
    const postedFour = [];
    const ctx4 = await browser.newContext({ viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true, colorScheme: "dark" });
    try {
      await ctx4.addInitScript(initStorage);
      const page = await ctx4.newPage();
      await mountRoutes(page, { agents, decisions: fourDecisions, limitsPayload: freshLimits, postedAnswers: postedFour, now, qrSvg });
      await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("phone-cockpit").waitFor({ timeout: 15_000 });
      await page.locator("#shell-v2-phone-tab-needs").tap();
      await page.getByTestId("decide-mock-q-more").waitFor({ timeout: 10_000 });
      assert.equal(await page.getByTestId("decide-mock-q-more").innerText(), "Show 1 more");
      await page.getByRole("button", { name: /Go with all/i }).tap();
      await page.getByTestId("boring-decision-undo-one-toggle").waitFor({ timeout: 5_000 });
      await page.getByTestId("boring-decision-undo-one-toggle").tap();
      await page.getByTestId("boring-decision-undo-one-ny-00000000000000001004").waitFor({ timeout: 5_000 });
      const pickerStyle = await page.evaluate(() => {
        const list = document.querySelector('[data-testid="boring-decision-undo-one-list"]');
        const asks = [...document.querySelectorAll(".boring-decision-undo-one-ask")];
        const btns = [...document.querySelectorAll(".boring-decision-undo-one-item .bdd-mock-q-undo-btn")];
        return {
          listHeight: Math.round(list?.getBoundingClientRect().height ?? 0),
          overflowY: list ? getComputedStyle(list).overflowY : "",
          lineClamps: asks.map((a) => getComputedStyle(a).webkitLineClamp),
          btnWidths: btns.map((b) => Math.round(b.getBoundingClientRect().width)),
          btnHeights: btns.map((b) => Math.round(b.getBoundingClientRect().height)),
        };
      });
      assert.equal(pickerStyle.overflowY, "auto");
      assert.ok(pickerStyle.listHeight <= 212, `picker list too tall at 360x640: ${pickerStyle.listHeight}px`);
      assert.ok(pickerStyle.lineClamps.every((c) => c === "2"), `expected 2-line clamp: ${JSON.stringify(pickerStyle.lineClamps)}`);
      assert.ok(new Set(pickerStyle.btnWidths).size === 1, `Undo buttons must share equal width: ${JSON.stringify(pickerStyle.btnWidths)}`);
      assert.ok(pickerStyle.btnHeights.every((h) => h >= 44), `Undo buttons must be >=44px tall: ${JSON.stringify(pickerStyle.btnHeights)}`);
      await page.getByTestId("boring-decision-undo-one-ny-00000000000000001004").tap();
      await page.waitForTimeout(5_600);
      assert.equal(postedFour.length, 1);
      assert.deepEqual(
        postedFour[0].answers.map((a) => a.id).sort(),
        ["ny-00000000000000001001", "ny-00000000000000001002", "ny-00000000000000001003"],
        "hidden 4th question undone via bottom-bar picker must never be POSTed",
      );
    } finally {
      await ctx4.close();
    }
  });
});
