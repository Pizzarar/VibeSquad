import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
if (skip) throw new Error(`Browser required for P2 tests: ${skip}`);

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
    {
      id: "beta",
      name: "Beta Tool",
      color: "#4fd6cf",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "core", name: "Core", code: "core" },
      ],
    },
  ],
};

function makeAgents(now = Date.now()) {
  return [
    {
      id: "lead-alpha",
      title: "Alpha Overlord",
      status: "running",
      provider: "claude",
      model: "claude-opus-4-6",
      cwd: "/ws/alpha",
      updatedAt: new Date(now - 20_000).toISOString(),
      labels: { team: "alpha", lane: "hub", role: "lead", profile: "claude-opus" },
    },
    {
      id: "worker-alpha-1",
      title: "alpha · ui · HUD polish",
      status: "running",
      provider: "codex",
      cwd: "/ws/alpha",
      updatedAt: new Date(now - 10_000).toISOString(),
      labels: { team: "alpha", lane: "ui", role: "worker" },
    },
    {
      id: "lead-beta",
      title: "Beta Overlord",
      status: "idle",
      provider: "claude",
      model: "claude-opus-4-6",
      cwd: "/ws/beta",
      updatedAt: new Date(now - 120_000).toISOString(),
      labels: { team: "beta", lane: "hub", role: "lead", profile: "claude-opus" },
    },
  ];
}

function makeDecisions(now = Date.now()) {
  return [
    {
      id: "ny-00000000000000002001",
      kind: "pick",
      source: "log",
      ask: "Ship the new HUD layout?",
      decides: "Replaces the old corner bars on phone and desktop.",
      lean: "Ship it",
      alts: ["Keep old HUD"],
      squad: "alpha",
      lane: "ui",
      ts: now - 300_000,
      structured: true,
      asker: { id: "lead-alpha", title: "Alpha Overlord" },
    },
    {
      id: "ny-00000000000000002002",
      kind: "yesno",
      source: "log",
      ask: "Enable beta telemetry?",
      decides: "Sends anonymous crash counts to the local log.",
      lean: "No",
      alts: ["Yes"],
      squad: "beta",
      lane: "core",
      ts: now - 60_000,
      structured: true,
      asker: { id: "lead-beta", title: "Beta Overlord" },
    },
  ];
}

function makeReturnDigest(baseUrl, { fault = null, empty = false, verdicts = [] } = {}) {
  const now = new Date().toISOString();
  const previewUrl = `${baseUrl}/__fixture/preview.html`;
  return {
    since: new Date(Date.now() - 86_400_000).toISOString(),
    generatedAt: now,
    studioBudget: null,
    registryFault: fault,
    projects: empty ? [
      { projectId: "alpha", name: "Alpha Game", playable: [], changes: [], decisions: { openCount: 0, recentCount: 0 }, status: { posture: "push", asleep: false, held: false, blockedCount: 0, running: true, budgetTracked: false, budget: "untracked", stoppedAtBudget: null } },
      { projectId: "beta", name: "Beta Tool", playable: [], changes: [], decisions: { openCount: 0, recentCount: 0 }, status: { posture: "maintain", asleep: false, held: false, blockedCount: 0, running: false, budgetTracked: false, budget: "untracked", stoppedAtBudget: null } },
    ] : [
      {
        projectId: "alpha",
        name: "Alpha Game",
        playable: [
          {
            kind: "version",
            versionId: "pv_alpha001",
            label: "HUD layout pass",
            status: "ready",
            createdAt: now,
            href: previewUrl,
            noteCount: 2,
            reviewPosition: null,
            contextRefs: [],
            evidence: [],
            verdicts,
            rejectHistory: [],
          },
          {
            kind: "playtest",
            label: "Menu redesign preview",
            href: previewUrl,
          },
        ],
        changes: [],
        decisions: { openCount: 1, recentCount: 0 },
        status: { posture: "push", asleep: false, held: false, blockedCount: 0, running: true, budgetTracked: false, budget: "untracked", stoppedAtBudget: null },
      },
      {
        projectId: "beta",
        name: "Beta Tool",
        playable: [
          {
            kind: "version",
            versionId: "pv_beta0001",
            label: "Search bar polish",
            status: "ready",
            createdAt: now,
            href: previewUrl,
            reviewPosition: null,
            contextRefs: [],
            evidence: [],
            verdicts: [],
            rejectHistory: [],
          },
        ],
        changes: [],
        decisions: { openCount: 1, recentCount: 0 },
        status: { posture: "maintain", asleep: false, held: false, blockedCount: 0, running: false, budgetTracked: false, budget: "untracked", stoppedAtBudget: null },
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
  window.__emitError = () => {
    for (const es of window.__esList) {
      if (es.readyState === 1 && typeof es.onerror === "function") {
        es.readyState = 2;
        es.onerror(new Event("error"));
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

async function openPhone(openPage, baseUrl, opts = {}) {
  const {
    path = "/?team=alpha",
    viewport = { width: 390, height: 844 },
    decisions = makeDecisions(),
    digest = makeReturnDigest(baseUrl),
    digestStatus = 200,
    onJudgment,
    onAgentInput,
    runnerUp = true,
  } = opts;
  const agents = makeAgents();
  const opened = await openPage({
    url: `${baseUrl}${path}`,
    initScript: SSE_INIT,
    contextOptions: { viewport, hasTouch: true, isMobile: true, colorScheme: "dark", userAgent: ANDROID_UA },
    routeHandlers: [
      ["**/__fixture/preview.html", r => r.fulfill({ contentType: "text/html", body: "<!doctype html><body style='background:#140c26;color:#f7f0ff;font-family:sans-serif;padding:24px'><h1>Fixture Preview Build</h1><p>Playable inside phone.</p></body>" })],
      ["**/api/teams", r => r.fulfill({ json: REGISTRY })],
      ["**/api/auth/status", r => r.fulfill({ json: { hostLabel: "Home PC", localAccess: "owner", role: "owner", restartRequest: null } })],
      ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
      ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
      ["**/__vibesquad/providers/quota-alerts", r => r.fulfill({ json: { quotaAlerts: [], tripwireAlerts: [] } })],
      ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: runnerUp } })],
      [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
      [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [] } })],
      ["**/__vibesquad/scheduler/status*", r => r.fulfill({ json: { ok: true, projects: { alpha: { currentWave: 1, kickoffCount: 0, held: false }, beta: { currentWave: 1, kickoffCount: 0, held: false } }, work: [] } })],
      ["**/__vibesquad/proposals/find*", r => r.fulfill({ json: { ok: true, items: [] } })],
      ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: decisions } })],
      ["**/__vibesquad/return*", r => {
        if (typeof digest === "function") return digest(r);
        if (digestStatus !== 200) return r.fulfill({ status: digestStatus, json: { ok: false, error: "unavailable" } });
        return r.fulfill({ json: digest });
      }],
      ["**/__vibesquad/judgments", async r => {
        if (onJudgment) return onJudgment(r);
        const body = r.request().postDataJSON();
        return r.fulfill({ json: { ok: true, judgment: { judgmentId: "jdg_test01", ...body, status: "active" } } });
      }],
      [/\/runner\/agents\/([^/]+)\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      [/\/runner\/agents\/([^/]+)\/input$/, async r => {
        if (onAgentInput) return onAgentInput(r);
        return r.fulfill({ json: { ok: true } });
      }],
    ],
  });
  await opened.page.getByTestId("phone-cockpit").waitFor();
  if (runnerUp) {
    await opened.page.waitForFunction(() => window.__esList?.length > 0);
    await opened.page.evaluate(a => window.__emitRoster(a), agents);
  }
  return { ...opened, agents };
}

test("P2 phone opens on Home with order Needs you -> Ready to try -> Projects, counts agree with Needs you tab, one-tap switch", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPhone(openPage, baseUrl);
    await page.getByTestId("phone-home").waitFor();

    // First tab is Home, no Projects tab
    const tabs = await page.getByRole("tablist", { name: "Cockpit", exact: true }).getByRole("tab")
      .evaluateAll(els => els.map(el => ({ id: el.id, text: el.firstChild.textContent, selected: el.getAttribute("aria-selected") })));
    assert.deepEqual(tabs.map(x => [x.id, x.selected]), [
      ["shell-v2-phone-tab-home", "true"],
      ["shell-v2-phone-tab-chat", "false"],
      ["shell-v2-phone-tab-try", "false"],
      ["shell-v2-phone-tab-needs", "false"],
    ]);
    assert.deepEqual(tabs.map(x => x.text), ["Home", "Chat", "Try", "Needs you"]);

    // Order of sections on Home: Needs you -> Ready to try -> Projects
    await page.getByTestId("phone-home-try").getByText("HUD layout pass").waitFor();
    const order = await page.evaluate(() => {
      const kpi = document.querySelector('[data-testid="phone-home-kpi-decide"]').getBoundingClientRect().top;
      const needs = document.querySelector('[data-testid="phone-home-needs"]').getBoundingClientRect().top;
      const ready = document.querySelector('[data-testid="phone-home-try"]').getBoundingClientRect().top;
      const projs = document.querySelector('[data-testid="phone-home-projects"]').getBoundingClientRect().top;
      return { kpi, needs, ready, projs };
    });
    assert.ok(order.kpi < order.needs && order.needs < order.ready && order.ready < order.projs, JSON.stringify(order));

    // Counts agree with Needs you tab badge
    const kpiCount = await page.getByTestId("phone-home-kpi-decide").locator(".phone-home-kpi-num").innerText();
    const tabBadge = await page.locator("#shell-v2-phone-tab-needs .shell-v2-decide-count").innerText();
    assert.equal(kpiCount, "2");
    assert.equal(tabBadge, kpiCount);
    assert.match(await page.getByTestId("phone-home-projects").innerText(), /Alpha Game[\s\S]*2 running[\s\S]*1 need you/);
    assert.match(await page.getByTestId("phone-home-projects").innerText(), /Beta Tool[\s\S]*0 running[\s\S]*1 need you/);

    // One-tap switch from Home to Beta Tool opens Beta Tool chat
    await page.getByRole("button", { name: "Open Beta Tool" }).tap();
    await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-chat")?.getAttribute("aria-selected") === "true");
    assert.match(await page.getByTestId("phone-squad-pill").innerText(), /Beta Tool/);
  });
});

test("P2 runner unreachable shows status unknown on Home, never 0 running", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPhone(openPage, baseUrl, { runnerUp: false });
    await page.getByTestId("phone-home").waitFor();
    const workingKpi = await page.getByTestId("phone-home-kpi-working").innerText();
    assert.match(workingKpi, /status unknown/i);
    assert.doesNotMatch(workingKpi, /\b0\b/);
    const projectsText = await page.getByTestId("phone-home-projects").innerText();
    assert.match(projectsText, /status unknown/i);
    assert.doesNotMatch(projectsText, /0 running/);
  });
});

test("P2 Try cards open on phone with Back to Try, confirm verdicts, prevent double tap, handle server refusal", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const judgments = [];
    const sends = [];
    let rejectJudgment = false;
    let rejectSend = false;

    const { page } = await openPhone(openPage, baseUrl, {
      onJudgment: async r => {
        const body = r.request().postDataJSON();
        judgments.push(body);
        await new Promise(res => setTimeout(res, 120));
        if (rejectJudgment) return r.fulfill({ status: 500, json: { ok: false, error: "db down" } });
        return r.fulfill({ json: { ok: true, judgment: { judgmentId: "jdg_test01", ...body, status: "active" } } });
      },
      onAgentInput: async r => {
        const url = r.request().url();
        const body = r.request().postDataJSON();
        sends.push({ url, body });
        await new Promise(res => setTimeout(res, 120));
        if (rejectSend) return r.fulfill({ status: 500, json: { ok: false, error: "runner refused" } });
        return r.fulfill({ json: { ok: true } });
      },
    });

    // Go to Try via Home Ready-to-try card directly into the viewer
    await page.getByRole("button", { name: /Try HUD layout pass in Alpha Game/ }).tap();
    const viewer = page.getByTestId("phone-try-viewer");
    await viewer.waitFor();
    assert.equal(await page.locator("#shell-v2-phone-tab-try").getAttribute("aria-selected"), "true");
    const frame = viewer.locator("iframe");
    await frame.waitFor();
    assert.match(await frame.getAttribute("src"), /__fixture\/preview\.html$/);

    // Return to Try cards
    await viewer.getByRole("button", { name: "Back to Try" }).tap();
    const firstCard = page.getByTestId("phone-try-card").first();
    await firstCard.waitFor();
    assert.equal(await firstCard.locator("a[target='_blank']").count(), 0, "no plain blue external link on card");

    // 1) "It's good" server refusal -> does NOT mark kept, shows alert
    rejectJudgment = true;
    await firstCard.getByRole("button", { name: "It's good" }).tap();
    await firstCard.getByRole("button", { name: "Yes, it's good" }).tap();
    await firstCard.getByRole("alert").waitFor();
    assert.equal(await firstCard.getByTestId("phone-try-kept").count(), 0);
    assert.equal(judgments.length, 1);

    // 2) "It's good" success + double tap sends only ONCE
    rejectJudgment = false;
    await firstCard.getByRole("button", { name: "Yes, it's good" }).evaluate(btn => {
      btn.click();
      btn.click();
    });
    await firstCard.getByTestId("phone-try-kept").waitFor();
    assert.equal(judgments.length, 2, "double tap must not send twice");
    assert.deepEqual(judgments[1], {
      project: "alpha",
      objectRef: "version:pv_alpha001",
      versionId: "pv_alpha001",
      kind: "keep",
    });

    // 3) "Send it back" server refusal keeps note intact
    rejectSend = true;
    await firstCard.getByRole("button", { name: "Send it back" }).tap();
    const confirmBtn = firstCard.getByRole("button", { name: "Confirm send back" });
    assert.equal(await confirmBtn.isDisabled(), true, "confirm requires a short note");
    const noteBox = firstCard.getByLabel("What needs fixing?");
    await noteBox.fill("Bottom text clips on small phone");
    await confirmBtn.tap();
    await firstCard.getByRole("alert").waitFor();
    assert.equal(await noteBox.inputValue(), "Bottom text clips on small phone");
    assert.equal(sends.length, 1);

    // 4) "Send it back" success + double tap sends only ONCE to Overlord
    rejectSend = false;
    await confirmBtn.evaluate(btn => {
      btn.click();
      btn.click();
    });
    await firstCard.getByText("Sent back to Overlord.").waitFor();
    assert.equal(sends.length, 2, "double tap must not send twice");
    assert.match(sends[1].url, /\/runner\/agents\/lead-alpha\/input$/);
    assert.match(sends[1].body.text, /HUD layout pass/);
    assert.match(sends[1].body.text, /pv_alpha001/);
    assert.match(sends[1].body.text, /Bottom text clips on small phone/);
  });
});

test("P2 360x640 tab bar fits 5 tabs (with simulated Timeline), all >= 44px targets, zero overflow", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPhone(openPage, baseUrl, { viewport: { width: 360, height: 640 } });
    await page.getByTestId("phone-home").waitFor();

    // Check 4 real tabs first
    const fourOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.equal(fourOverflow, 0);

    // Simulate adding the 5th tab (Timeline) between Chat and Try without changing product code
    const result = await page.evaluate(() => {
      const nav = document.querySelector(".shell-v2-phone-tabs");
      const tryTab = document.querySelector("#shell-v2-phone-tab-try");
      const timeline = document.createElement("button");
      timeline.type = "button";
      timeline.setAttribute("role", "tab");
      timeline.textContent = "Timeline";
      nav.insertBefore(timeline, tryTab);
      const navRect = nav.getBoundingClientRect();
      const buttons = [...nav.querySelectorAll("button")].map(btn => {
        const r = btn.getBoundingClientRect();
        return {
          text: btn.textContent?.trim(),
          w: r.width,
          h: r.height,
          left: r.left,
          right: r.right,
          clipped: btn.scrollWidth > btn.clientWidth + 1,
        };
      });
      return {
        scrollOverflow: document.documentElement.scrollWidth - window.innerWidth,
        navOverflow: nav.scrollWidth - nav.clientWidth,
        navRight: navRect.right,
        buttons,
      };
    });

    assert.equal(result.scrollOverflow, 0, "no horizontal page overflow with 5 tabs at 360px");
    assert.equal(result.navOverflow, 0, "no tab bar overflow with 5 tabs at 360px");
    assert.equal(result.buttons.length, 5);
    for (const btn of result.buttons) {
      assert.ok(btn.w >= 44 && btn.h >= 44, `tab "${btn.text}" too small: ${btn.w}x${btn.h}`);
      assert.ok(btn.right <= result.navRight + 1, `tab "${btn.text}" extends past viewport: ${btn.right} > ${result.navRight}`);
      assert.equal(btn.clipped, false, `tab "${btn.text}" text clipped`);
    }
  });
});

test("P2 deep links land on their targets and reload keeps the user on their current tab", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    // Worker deep link -> Chat
    const w = await openPhone(openPage, baseUrl, { path: "/?team=alpha&agent=worker-alpha-1" });
    await w.page.getByTestId("phone-worker-head").waitFor();
    assert.equal(await w.page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true");
    await w.page.close();

    // Decisions deep link -> Needs you
    const d = await openPhone(openPage, baseUrl, { path: "/?team=alpha&view=decisions" });
    await d.page.getByTestId("boring-decision-desk").waitFor();
    assert.equal(await d.page.locator("#shell-v2-phone-tab-needs").getAttribute("aria-selected"), "true");
    await d.page.close();

    // Station try deep link -> Try
    const tr = await openPhone(openPage, baseUrl, { path: "/?team=alpha&agent=station:try" });
    await tr.page.getByTestId("phone-try").waitFor();
    assert.equal(await tr.page.locator("#shell-v2-phone-tab-try").getAttribute("aria-selected"), "true");
    await tr.page.close();

    // Reload stays on Try instead of jumping back to Home
    const r = await openPhone(openPage, baseUrl);
    await r.page.getByTestId("phone-home").waitFor();
    await r.page.locator("#shell-v2-phone-tab-try").tap();
    await r.page.getByTestId("phone-try").waitFor();
    await r.page.reload();
    await r.page.getByTestId("phone-try").waitFor();
    assert.equal(await r.page.locator("#shell-v2-phone-tab-try").getAttribute("aria-selected"), "true");
    await r.page.close();
  });
});

test("P2 empty, failed, and partly failed states on Home and Try read plainly", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    // Empty
    const e = await openPhone(openPage, baseUrl, { decisions: [], digest: makeReturnDigest(baseUrl, { empty: true }) });
    await e.page.getByText("Nothing needs you right now.").waitFor();
    await e.page.getByText("Nothing ready to try yet.").waitFor();
    await e.page.close();

    // Failed digest
    const f = await openPhone(openPage, baseUrl, { digestStatus: 500 });
    await f.page.getByRole("alert").filter({ hasText: "Could not load playable results." }).waitFor();
    await f.page.locator("#shell-v2-phone-tab-try").tap();
    await f.page.getByRole("alert").filter({ hasText: "Playable results are unavailable." }).waitFor();
    await f.page.close();

    // Partly failed (registry fault)
    const p = await openPhone(openPage, baseUrl, {
      digest: makeReturnDigest(baseUrl, { fault: { kind: "registry-fault", code: "COLLISION", collisions: ["alpha"], title: "One project registry conflict", text: "Check registry" } }),
    });
    await p.page.getByRole("alert").filter({ hasText: "One project registry conflict" }).waitFor();
    await p.page.close();
  });
});
