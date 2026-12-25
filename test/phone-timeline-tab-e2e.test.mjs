import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession, REPO_ROOT } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
if (skip) throw new Error(`Browser required for phone timeline tab tests: ${skip}`);

const ANDROID_UA = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile Safari/537.36";

const REGISTRY = {
  folders: [],
  teams: [
    {
      id: "alpha",
      name: "Alpha Game",
      color: "#9b72e8",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "ui", name: "Interface", code: "ui" },
      ],
    },
  ],
};

function makePromisesPayload() {
  const ui = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "docs", "promises", "vibesquad-ui.json"), "utf8"));
  return {
    promises: [
      {
        ...ui,
        updatedAt: "2026-12-25T13:00:00Z",
        parts: ui.parts.map((p) => ({
          ...p,
          ready: p.pieces.length > 0 && p.pieces.every((pc) => pc.done),
          working: p.id === "timeline" ? [{ agentId: "lead-alpha", title: "Alpha Overlord" }] : [],
        })),
      },
    ],
  };
}

function makeAgents(status = "running") {
  const now = Date.now();
  return [
    {
      id: "lead-alpha",
      title: "Alpha Overlord",
      status,
      provider: "claude",
      model: "claude-opus-4-6",
      cwd: "/ws/alpha",
      updatedAt: new Date(now - 20_000).toISOString(),
      labels: { team: "alpha", lane: "hub", role: "lead", profile: "claude-opus" },
    },
  ];
}

function makeDigest(baseUrl, { partial = false } = {}) {
  const now = new Date().toISOString();
  const previewUrl = `${baseUrl}/__fixture/preview.html`;
  return {
    since: new Date(Date.now() - 86_400_000).toISOString(),
    generatedAt: now,
    studioBudget: null,
    registryFault: partial ? { title: "Some project results are unavailable." } : null,
    projects: [
      {
        projectId: "alpha",
        name: "Alpha Game",
        playable: [
          {
            kind: "preview",
            label: "HUD layout pass",
            href: `${previewUrl}?item=1`,
            noteCount: 1,
          },
          {
            kind: "preview",
            label: "Menu redesign preview",
            href: `${previewUrl}?item=2`,
            noteCount: 0,
          },
        ],
        changes: [],
        decisions: { openCount: 0, recentCount: 0 },
        status: { posture: "push", asleep: false, held: false, blockedCount: 0, running: true, budgetTracked: false, budget: "untracked", stoppedAtBudget: null },
      },
    ],
  };
}

const SSE_INIT = `
  localStorage.setItem("vs.vibePicked", "1");
  window.__esList = [];
  window.__emitRoster = (agents) => {
    for (const es of window.__esList) {
      if (es.readyState === 1 && typeof es.onmessage === "function") {
        es.onmessage({ data: JSON.stringify({ kind: "connected" }) });
        es.onmessage({ data: JSON.stringify({ kind: "roster", agents }) });
      }
    }
  };
  window.EventSource = class {
    constructor() {
      this.readyState = 1;
      window.__esList.push(this);
      setTimeout(() => { this.onopen?.(); }, 0);
    }
    close() { this.readyState = 2; }
  };
`;

const SPEECH_INIT = `
  window.__speechLog = { started: 0, stopped: 0, lastInstance: null };
  window.SpeechRecognition = class {
    constructor() {
      this.lang = "en-US";
      this.interimResults = false;
      this.onresult = null;
      this.onend = null;
      this.onerror = null;
      window.__speechLog.lastInstance = this;
    }
    start() { window.__speechLog.started++; }
    stop() {
      window.__speechLog.stopped++;
      // Real Web Speech API flushes the final buffered words asynchronously on stop().
      setTimeout(() => {
        this.onresult?.({ results: [[{ transcript: "final spoken words" }]] });
        this.onend?.();
      }, 20);
    }
  };
`;

async function openRealPhone(openPage, baseUrl, opts = {}) {
  const {
    path: routePath = "/?team=alpha",
    viewport = { width: 390, height: 844 },
    status = "running",
    partial = false,
    failSend = false,
    initScript = "",
  } = opts;
  const agents = makeAgents(status);
  const promisesPayload = makePromisesPayload();
  const opened = await openPage({
    url: `${baseUrl}${routePath}`,
    initScript: `${SSE_INIT}\n${initScript}`,
    contextOptions: { viewport, hasTouch: true, isMobile: true, colorScheme: "dark", userAgent: ANDROID_UA },
    routeHandlers: [
      ["**/__fixture/preview.html", r => r.fulfill({ contentType: "text/html", body: "<!doctype html><body>Preview</body>" })],
      ["**/api/teams", r => r.fulfill({ json: REGISTRY })],
      ["**/api/auth/status", r => r.fulfill({ json: { hostLabel: "Home PC", localAccess: "owner", role: "owner", restartRequest: null } })],
      ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
      ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
      ["**/__vibesquad/providers/quota-alerts", r => r.fulfill({ json: { quotaAlerts: [], tripwireAlerts: [] } })],
      ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
      [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
      [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [] } })],
      ["**/__vibesquad/scheduler/status*", r => r.fulfill({ json: { ok: true, projects: { alpha: { currentWave: 1, kickoffCount: 0, held: false } }, work: [] } })],
      ["**/__vibesquad/proposals/find*", r => r.fulfill({ json: { ok: true, items: [] } })],
      ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: [] } })],
      ["**/__vibesquad/timeline-promises*", r => r.fulfill({ json: promisesPayload })],
      ["**/__vibesquad/return*", r => r.fulfill({ json: makeDigest(baseUrl, { partial }) })],
      [/\/runner\/agents\/([^/]+)\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      [/\/runner\/agents\/([^/]+)\/input$/, async r => {
        if (failSend) return r.fulfill({ status: 500, json: { error: "Runner offline" } });
        return r.fulfill({ json: { ok: true } });
      }],
    ],
  });
  await opened.page.getByTestId("phone-cockpit").waitFor();
  await opened.page.waitForFunction(() => window.__esList?.length > 0);
  await opened.page.evaluate(a => window.__emitRoster(a), agents);
  return opened;
}

test("real PhoneCockpit mounts PhoneTimeline tab in order Home, Chat, Timeline, Try, Needs you; Back closes one layer at a time", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openRealPhone(openPage, baseUrl, { viewport: { width: 360, height: 640 } });
    await page.getByTestId("phone-home").waitFor();

    // Seed a prior entry so we can verify leaving Timeline doesn't leave a dead Back entry.
    await page.evaluate(url => {
      history.replaceState({ sentinel: "prior" }, "", `${url}/__fixture/preview.html`);
      history.pushState({ sentinel: "app" }, "", `${url}/?team=alpha`);
    }, baseUrl);
    await page.reload();
    await page.getByTestId("phone-home").waitFor();
    await page.waitForFunction(() => window.__esList?.length > 0);
    await page.evaluate(a => window.__emitRoster(a), makeAgents());

    // Exact 5-tab order, all >= 44px, zero overflow at 360x640
    const navStats = await page.evaluate(() => {
      const nav = document.querySelector(".shell-v2-phone-tabs");
      const btns = [...nav.querySelectorAll("button")].map(b => {
        const r = b.getBoundingClientRect();
        return { id: b.id, label: b.firstChild.textContent, w: r.width, h: r.height, clipped: b.scrollWidth > b.clientWidth + 1 };
      });
      return { overflow: document.documentElement.scrollWidth - window.innerWidth, btns };
    });
    assert.equal(navStats.overflow, 0);
    assert.deepEqual(navStats.btns.map(b => [b.id, b.label]), [
      ["shell-v2-phone-tab-home", "Home"],
      ["shell-v2-phone-tab-chat", "Chat"],
      ["shell-v2-phone-tab-timeline", "Timeline"],
      ["shell-v2-phone-tab-try", "Try"],
      ["shell-v2-phone-tab-needs", "Needs you"],
    ]);
    for (const b of navStats.btns) {
      assert.ok(b.w >= 44 && b.h >= 44, `${b.label} too small: ${b.w}x${b.h}`);
      assert.equal(b.clipped, false, `${b.label} clipped`);
    }

    // Open Timeline tab -> real PhoneTimeline mounts with data-phone="true"
    await page.locator("#shell-v2-phone-tab-timeline").tap();
    const pv = page.getByTestId("promise-view");
    await pv.waitFor();
    assert.equal(await pv.getAttribute("data-phone"), "true");

    // Open a part detail sheet via Donut or Map card
    const donutBtn = pv.getByRole("button", { name: "Donut" });
    if (await donutBtn.isVisible().catch(() => false)) {
      await donutBtn.tap();
    }
    const openSheetBtn = pv.locator(".pv-phone-part-card, .pv-phone-open-btn, [data-testid='pv-phone-open-part']").first();
    await openSheetBtn.waitFor();
    await openSheetBtn.tap();
    await page.waitForFunction(() => Boolean(history.state?.__vsPvPartSheet));
    const sheetToken = await page.evaluate(() => history.state.__vsPvPartSheet);

    // Open ⋯ menu on top of the Timeline sheet -> __vsPvPartSheet must be preserved
    await page.getByTestId("phone-more").tap();
    await page.waitForFunction(() => Array.isArray(history.state?.__vsPhoneLayers) && history.state.__vsPhoneLayers.length === 1);
    assert.equal(await page.evaluate(() => history.state.__vsPvPartSheet), sheetToken, "__vsPvPartSheet preserved under menu");

    // Back #1 closes menu only; sheet stays open and __vsPvPartSheet remains
    await page.goBack();
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
    assert.equal(await page.evaluate(() => history.state.__vsPvPartSheet), sheetToken, "__vsPvPartSheet survives menu Back");
    assert.equal(await page.locator("#shell-v2-phone-tab-timeline").getAttribute("aria-selected"), "true");

    // Back #2 closes sheet only; stays on Timeline tab
    await page.goBack();
    await page.waitForFunction(() => !history.state?.__vsPvPartSheet);
    assert.equal(await page.locator("#shell-v2-phone-tab-timeline").getAttribute("aria-selected"), "true");

    // Open sheet again, then tap Chat tab -> unwinds __vsPvPartSheet cleanly (no dead Back entry)
    await openSheetBtn.tap();
    await page.waitForFunction(() => Boolean(history.state?.__vsPvPartSheet));
    await page.locator("#shell-v2-phone-tab-chat").tap();
    await page.waitForFunction(() => !history.state?.__vsPvPartSheet);
    assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true");
    await page.goBack();
    await page.waitForFunction(() => location.pathname === "/__fixture/preview.html");
  });
});

test("real PhoneCockpit Timeline Ask Overlord switches to Overlord chat", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openRealPhone(openPage, baseUrl);
    await page.locator("#shell-v2-phone-tab-timeline").tap();
    const pv = page.getByTestId("promise-view");
    await pv.waitFor();
    const askBtn = pv.getByRole("button", { name: /Ask Overlord/i });
    await askBtn.waitFor();
    await askBtn.tap();
    assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true");
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");
  });
});

test("Try badge keeps '+' on partial digests and decrements without lagging behind", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openRealPhone(openPage, baseUrl, { partial: true });
    const kpi = page.getByTestId("phone-home-kpi-try");
    const tryBadge = page.locator("#shell-v2-phone-tab-try .shell-v2-decide-count");
    await kpi.getByText("2+").waitFor();
    await tryBadge.waitFor();
    assert.equal(await tryBadge.innerText(), "2+", "Try tab badge must match Home KPI partial '+'");

    // Mark one item good on Try -> badge updates immediately to 1+ (not lagging at 2+)
    await page.locator("#shell-v2-phone-tab-try").tap();
    const card = page.getByTestId("phone-try-card").first();
    await card.waitFor();
    await card.getByRole("button", { name: "It's good" }).tap();
    await card.getByRole("button", { name: "Yes, it's good" }).tap();
    await card.getByTestId("phone-try-kept").waitFor();
    assert.equal(await tryBadge.innerText(), "1+", "Try tab badge must drop immediately to 1+ without lagging");
  });
});

test("idea-3743: Stop/Send now spacing, spoken names, >=44px Retry/Dismiss, no draft restore on inline failed send, dictation keeps last words on tab switch", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    // 1) Busy row layout + spacing + accessible names at 320px, 360px, 390px
    for (const width of [320, 360, 390]) {
      const { page } = await openRealPhone(openPage, baseUrl, {
        path: "/?team=alpha",
        viewport: { width, height: 640 },
        status: "running",
        initScript: SPEECH_INIT,
      });
      await page.locator("#shell-v2-phone-tab-chat").tap();
      const stopBtn = page.getByTestId("composer-stop-btn");
      const sendNowBtn = page.getByTestId("composer-interrupt-btn");
      const queueBtn = page.locator(".shell-v2-chat-send");
      await stopBtn.waitFor();
      await sendNowBtn.waitFor();
      await queueBtn.waitFor();

      assert.equal(await sendNowBtn.getAttribute("aria-label"), "Send now", `width=${width}: Send now spoken name`);
      assert.equal((await sendNowBtn.innerText()).trim(), "Send now", `width=${width}: Send now visible label`);
      assert.equal(await queueBtn.getAttribute("aria-label"), "Queue", `width=${width}: Queue spoken name`);
      assert.equal((await queueBtn.innerText()).trim(), "Queue", `width=${width}: Queue visible label`);

      const metrics = await page.evaluate(() => {
        const stop = document.querySelector('[data-testid="composer-stop-btn"]').getBoundingClientRect();
        const sendNow = document.querySelector('[data-testid="composer-interrupt-btn"]').getBoundingClientRect();
        const queue = document.querySelector(".shell-v2-chat-send").getBoundingClientRect();
        const attach = document.querySelector('[data-testid="boring-composer-attach-btn"]').getBoundingClientRect();
        const mic = document.querySelector('[data-testid="one-chat-dictate"]')?.getBoundingClientRect() ?? null;
        return {
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          stopToSendNow: sendNow.left - stop.right,
          sendNowToQueue: queue.left - sendNow.right,
          micSameRowAsAttach: mic ? Math.abs(mic.top - attach.top) < 4 : true,
          stopH: stop.height,
          sendNowH: sendNow.height,
          queueH: queue.height,
        };
      });
      assert.equal(metrics.overflow, 0, `width=${width}: zero overflow`);
      assert.ok(metrics.stopToSendNow >= 7.5, `width=${width}: Stop->Send now gap too tight (${metrics.stopToSendNow}px)`);
      assert.ok(metrics.sendNowToQueue >= 7.5, `width=${width}: Send now->Queue gap too tight (${metrics.sendNowToQueue}px)`);
      assert.equal(metrics.micSameRowAsAttach, true, `width=${width}: Mic stayed on Row 2 with Attach`);
      assert.ok(metrics.stopH >= 44 && metrics.sendNowH >= 44 && metrics.queueH >= 44, `width=${width}: >=44px targets`);

      // Test dictation keeps final words when switching Chat -> Timeline (only once at 360px)
      if (width === 360) {
        const micBtn = page.getByTestId("one-chat-dictate");
        await micBtn.tap();
        assert.equal(await micBtn.getAttribute("aria-pressed"), "true");
        await page.locator("#shell-v2-phone-tab-timeline").tap();
        await page.getByTestId("promise-view").waitFor();
        await page.waitForTimeout(80);
        await page.locator("#shell-v2-phone-tab-chat").tap();
        const draftVal = await page.locator(".composer textarea").inputValue();
        assert.match(draftVal, /final spoken words/, "dictation kept last words emitted after stop() on tab switch");
      }
      await page.close();
    }

    // 2) Failed send on idle phone chat: Retry & Dismiss >= 44px AND composer draft is NOT restored
    const failed = await openRealPhone(openPage, baseUrl, {
      path: "/?team=alpha",
      viewport: { width: 390, height: 844 },
      status: "idle",
      failSend: true,
    });
    await failed.page.locator("#shell-v2-phone-tab-chat").tap();
    const ta = failed.page.locator(".composer textarea");
    await ta.waitFor();
    await ta.fill("Do not duplicate me");
    await failed.page.locator(".shell-v2-chat-send").tap();
    const bubble = failed.page.getByTestId("tl-pending-failed");
    await bubble.waitFor();

    assert.equal(await ta.inputValue(), "", "draft must NOT be restored when inline failed bubble shows Retry/Dismiss");
    const btnSizes = await bubble.locator('[role="alert"] button').evaluateAll(els => els.map(el => {
      const r = el.getBoundingClientRect();
      return { text: el.textContent?.trim(), w: r.width, h: r.height };
    }));
    assert.equal(btnSizes.length, 2);
    for (const b of btnSizes) {
      assert.ok(b.w >= 44 && b.h >= 44, `failed bubble button "${b.text}" must be >=44px, got ${b.w}x${b.h}`);
    }
    await failed.page.close();
  });
});

test("Donut is default Timeline view at 390px and 320px, status text is unclipped, pick persists, and Home clears bottom tabs at 320px", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    for (const vp of [{ width: 390, height: 844 }, { width: 320, height: 640 }]) {
      const { page } = await openRealPhone(openPage, baseUrl, {
        viewport: vp,
      });
      await page.getByTestId("phone-home").waitFor();

      if (vp.width === 320) {
        // Measure all 5 bottom tabs at 320px (with Try badge visible)
        const tryBadge = page.locator("#shell-v2-phone-tab-try .shell-v2-decide-count");
        await tryBadge.waitFor();
        const tabStats = await page.evaluate(() => {
          const nav = document.querySelector(".shell-v2-phone-tabs");
          const navOverflow = nav.scrollWidth - nav.clientWidth;
          const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
          const btns = [...nav.querySelectorAll("button")].map((b) => {
            const r = b.getBoundingClientRect();
            return {
              id: b.id,
              text: b.textContent?.trim(),
              w: Math.round(r.width * 10) / 10,
              fontSize: getComputedStyle(b).fontSize,
              clipped: b.scrollWidth > b.clientWidth + 1,
            };
          });
          return { navOverflow, docOverflow, btns };
        });
        console.log("320px tab stats:", JSON.stringify(tabStats));
        assert.equal(tabStats.docOverflow, 0, `320px doc overflow: ${JSON.stringify(tabStats)}`);
        assert.equal(tabStats.navOverflow, 0, `320px tab bar overflow: ${JSON.stringify(tabStats)}`);
        for (const b of tabStats.btns) {
          assert.equal(b.clipped, false, `320px tab clipped: ${JSON.stringify(b)}`);
        }

        // Scroll Home to the bottom and verify the last card clears the bottom tab bar
        const homeClearance = await page.evaluate(() => {
          const home = document.querySelector(".phone-home");
          home.scrollTop = home.scrollHeight;
          const cards = [...home.querySelectorAll(".phone-home-card")];
          const last = cards[cards.length - 1];
          const lastRect = last?.getBoundingClientRect();
          const tabsRect = document.querySelector(".shell-v2-phone-tabs")?.getBoundingClientRect();
          return {
            lastBottom: lastRect?.bottom ?? 9999,
            tabsTop: tabsRect?.top ?? 0,
            paddingBottom: getComputedStyle(home).paddingBottom,
          };
        });
        assert.ok(
          homeClearance.lastBottom <= homeClearance.tabsTop + 1,
          `Last Home card sits behind bottom tabs at 320px: ${JSON.stringify(homeClearance)}`,
        );
      }

      // Open Timeline with no saved preference -> Donut is default
      await page.locator("#shell-v2-phone-tab-timeline").tap();
      const pv = page.getByTestId("promise-view");
      await pv.waitFor();
      assert.equal(await pv.getAttribute("data-mode"), "donut", `width=${vp.width}: Donut should be default`);
      await pv.getByTestId("pv-donut-view").waitFor();

      // Verify Donut status text is NOT clipped (no nowrap/ellipsis overflow)
      const statusCheck = await page.evaluate(() => {
        const el = document.querySelector(".pv-phone-preview-status");
        if (!el) return { found: false };
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const card = el.closest(".pv-phone-preview-card")?.getBoundingClientRect();
        return {
          found: true,
          text: el.textContent?.trim(),
          whiteSpace: cs.whiteSpace,
          overflowX: el.scrollWidth - el.clientWidth,
          rightInCard: card ? r.right <= card.right + 1 : true,
          docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      assert.equal(statusCheck.found, true, `width=${vp.width}: Donut preview status should exist`);
      assert.ok(statusCheck.overflowX <= 1, `width=${vp.width}: Donut status text clipped: ${JSON.stringify(statusCheck)}`);
      assert.equal(statusCheck.rightInCard, true, `width=${vp.width}: Donut status overflows card: ${JSON.stringify(statusCheck)}`);
      assert.equal(statusCheck.docOverflow, 0, `width=${vp.width}: doc overflow on Donut`);

      // Switch to Map -> one tap away, Full view button hidden, and pick persists across reload
      await pv.getByTestId("pv-switch-map").tap();
      assert.equal(await pv.getAttribute("data-mode"), "map");
      assert.equal(await pv.getByTestId("pv-map-fit").count(), 0, "Full view button hidden on phone");
      assert.equal(await page.evaluate(() => localStorage.getItem("vs.timeline.promiseView.v1")), "map");

      await page.reload();
      await page.getByTestId("phone-cockpit").waitFor();
      await page.waitForFunction(() => window.__esList?.length > 0);
      await page.evaluate((a) => window.__emitRoster(a), makeAgents());
      if (await page.locator("#shell-v2-phone-tab-timeline").getAttribute("aria-selected") !== "true") {
        await page.locator("#shell-v2-phone-tab-timeline").tap();
      }
      await page.getByTestId("promise-view").waitFor();
      assert.equal(await page.getByTestId("promise-view").getAttribute("data-mode"), "map", "Saved Map pick persists");
      await page.close();
    }
  });
});
