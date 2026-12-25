import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const SHOTS = process.env.P2_SHOTS || "";
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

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

    // First tab is Home, then Chat, Timeline, Try, Needs you; no Projects tab
    const tabs = await page.getByRole("tablist", { name: "Cockpit", exact: true }).getByRole("tab")
      .evaluateAll(els => els.map(el => ({ id: el.id, text: el.firstChild.textContent, selected: el.getAttribute("aria-selected") })));
    assert.deepEqual(tabs.map(x => [x.id, x.selected]), [
      ["shell-v2-phone-tab-home", "true"],
      ["shell-v2-phone-tab-chat", "false"],
      ["shell-v2-phone-tab-timeline", "false"],
      ["shell-v2-phone-tab-try", "false"],
      ["shell-v2-phone-tab-needs", "false"],
    ]);
    assert.deepEqual(tabs.map(x => x.text), ["Home", "Chat", "Timeline", "Try", "Needs you"]);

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
    assert.doesNotMatch(await firstCard.innerText(), /pv_alpha001/, "no raw version id on Try card");
    assert.match(await firstCard.innerText(), /Saved build/, "plain words for build kind");
    assert.match(await page.getByTestId("phone-try-count").innerText(), /2 for Alpha Game/);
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

test("P2 360x640 tab bar fits 5 real tabs (Home, Chat, Timeline, Try, Needs you), all >= 44px targets, zero overflow", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPhone(openPage, baseUrl, { viewport: { width: 360, height: 640 } });
    await page.getByTestId("phone-home").waitFor();

    const result = await page.evaluate(() => {
      const nav = document.querySelector(".shell-v2-phone-tabs");
      const navRect = nav.getBoundingClientRect();
      const buttons = [...nav.querySelectorAll("button")].map(btn => {
        const r = btn.getBoundingClientRect();
        return {
          id: btn.id,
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
    assert.deepEqual(result.buttons.map(b => b.id), [
      "shell-v2-phone-tab-home",
      "shell-v2-phone-tab-chat",
      "shell-v2-phone-tab-timeline",
      "shell-v2-phone-tab-try",
      "shell-v2-phone-tab-needs",
    ]);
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
    assert.equal(await f.page.getByTestId("phone-try").getByRole("button", { name: "Retry" }).count(), 1, "only one Retry button on load failure");
    await f.page.close();

    // Partly failed (registry fault)
    const p = await openPhone(openPage, baseUrl, {
      digest: makeReturnDigest(baseUrl, { fault: { kind: "registry-fault", code: "COLLISION", collisions: ["alpha"], title: "One project registry conflict", text: "Check registry" } }),
    });
    await p.page.getByRole("alert").filter({ hasText: "One project registry conflict" }).waitFor();
    assert.equal(await p.page.getByTestId("phone-home-kpi-try").locator(".phone-home-kpi-num").innerText(), "3+");
    assert.match(await p.page.getByTestId("phone-home-kpi-try").locator(".phone-home-kpi-label").innerText(), /partial/i);
    await p.page.close();

    // Partly failed (project missing playable array, 0 loaded) -> shows "—" not "0"
    const pm = await openPhone(openPage, baseUrl, {
      digest: {
        since: new Date(Date.now() - 86_400_000).toISOString(),
        generatedAt: new Date().toISOString(),
        studioBudget: null,
        registryFault: null,
        projects: [
          { projectId: "alpha", name: "Alpha Game", playable: null, changes: [], decisions: { openCount: 0, recentCount: 0 }, status: { posture: "push", asleep: false, held: false, blockedCount: 0, running: true, budgetTracked: false, budget: "untracked", stoppedAtBudget: null } },
        ],
      },
    });
    await pm.page.getByRole("alert").filter({ hasText: "Some project results are unavailable." }).waitFor();
    assert.equal(await pm.page.getByTestId("phone-home-kpi-try").locator(".phone-home-kpi-num").innerText(), "—");
    assert.equal(await pm.page.getByText("Nothing ready to try yet.").count(), 0);
    await pm.page.close();
  });
});

test("P2 fix 1: non-build kept state persists across Try remount and appears on Home without double-sending", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const sends = [];
    const { page } = await openPhone(openPage, baseUrl, {
      onAgentInput: async r => {
        sends.push(r.request().postDataJSON());
        return r.fulfill({ json: { ok: true } });
      },
    });

    await page.getByTestId("phone-home-try").getByText("Menu redesign preview").waitFor();
    assert.equal(await page.getByTestId("phone-home-kpi-try").locator(".phone-home-kpi-num").innerText(), "3");

    // Go to Try and mark the non-build playtest item good
    await page.locator("#shell-v2-phone-tab-try").tap();
    const playtestCard = page.getByTestId("phone-try-card").filter({ hasText: "Menu redesign preview" });
    await playtestCard.waitFor();
    await playtestCard.getByRole("button", { name: "It's good" }).tap();
    await playtestCard.getByRole("button", { name: "Yes, it's good" }).tap();
    await playtestCard.getByTestId("phone-try-kept").waitFor();
    assert.equal(sends.length, 1);

    // Go to Home: Home must show Kept pill and decrement "waiting for you to try" count to 2
    await page.locator("#shell-v2-phone-tab-home").tap();
    const homeRow = page.getByTestId("phone-home-try").locator(".phone-home-try-card").filter({ hasText: "Menu redesign preview" });
    await homeRow.waitFor();
    await homeRow.getByText("Kept", { exact: true }).waitFor();
    assert.equal(await page.getByTestId("phone-home-kpi-try").locator(".phone-home-kpi-num").innerText(), "2");
    assert.match(await page.getByTestId("phone-home-kpi-try").innerText(), /waiting for you to try/i);
    assert.doesNotMatch(await page.getByTestId("phone-home-kpi-try").innerText(), /not kept yet/i);

    // Return to Try (remounted): Kept persists and "It's good" button is gone so it cannot be sent twice
    await page.locator("#shell-v2-phone-tab-try").tap();
    const cardAgain = page.getByTestId("phone-try-card").filter({ hasText: "Menu redesign preview" });
    await cardAgain.getByTestId("phone-try-kept").waitFor();
    assert.equal(await cardAgain.getByRole("button", { name: "It's good" }).count(), 0);
    assert.equal(sends.length, 1);
  });
});

test("P2 fix 2: failed Refresh keeps last cards with plain error and Retry, never Failed to fetch", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let failDigest = false;
    const { page } = await openPhone(openPage, baseUrl, {
      digest: r => failDigest
        ? r.abort("failed")
        : r.fulfill({ json: makeReturnDigest(baseUrl) }),
      onAgentInput: r => r.abort("failed"),
    });

    await page.locator("#shell-v2-phone-tab-try").tap();
    const firstCard = page.getByTestId("phone-try-card").first();
    await firstCard.waitFor();

    // Refresh fails with network abort -> keeps cards and shows plain-words error with Retry
    failDigest = true;
    await page.getByRole("button", { name: "Refresh" }).tap();
    const alert = page.getByTestId("phone-try").getByRole("alert").filter({ hasText: /Could not refresh playable results/i });
    await alert.waitFor();
    assert.doesNotMatch(await page.getByTestId("phone-try").innerText(), /failed to fetch/i);
    assert.equal(await page.getByTestId("phone-try-card").count(), 2, "last cards stay visible on failed Refresh");

    // Retry succeeds -> alert clears
    failDigest = false;
    await alert.getByRole("button", { name: "Retry" }).tap();
    await alert.waitFor({ state: "detached" });
    assert.equal(await page.getByTestId("phone-try-card").count(), 2);

    // Network abort on "It's good" for non-build item never prints "Failed to fetch"
    const playtestCard = page.getByTestId("phone-try-card").filter({ hasText: "Menu redesign preview" });
    await playtestCard.getByRole("button", { name: "It's good" }).tap();
    await playtestCard.getByRole("button", { name: "Yes, it's good" }).tap();
    const errText = await playtestCard.getByRole("alert").innerText();
    assert.doesNotMatch(errText, /failed to fetch/i);
    assert.match(errText, /couldn't save/i);
  });
});

test("P2 fix 3: system Back closes viewer without leaving page, Back button leaves no stray history entry", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPhone(openPage, baseUrl, { path: "/?team=alpha" });
    // Navigate to a known prior loopback page so we can verify no stray history entry remains
    await page.evaluate(url => {
      history.replaceState({ sentinel: "prior" }, "", `${url}/__fixture/preview.html`);
      history.pushState({ sentinel: "app" }, "", `${url}/?team=alpha`);
    }, baseUrl);
    await page.reload();
    await page.getByTestId("phone-home").waitFor();

    // Open viewer via Try tab
    await page.locator("#shell-v2-phone-tab-try").tap();
    const card = page.getByTestId("phone-try-card").first();
    await card.waitFor();
    const lenBefore = await page.evaluate(() => history.length);
    await card.getByRole("button", { name: /Try HUD layout pass/ }).tap();
    const viewer = page.getByTestId("phone-try-viewer");
    await viewer.waitFor();
    assert.equal(await page.evaluate(() => history.length), lenBefore + 1);

    // 1) System Back closes the viewer instead of leaving the page
    await page.goBack();
    await viewer.waitFor({ state: "detached" });
    await page.getByTestId("phone-try").waitFor();
    assert.match(page.url(), /\?team=alpha/);

    // 2) Reopen viewer, then close by its button -> no stray entry left
    await card.getByRole("button", { name: /Try HUD layout pass/ }).tap();
    await viewer.waitFor();
    await viewer.getByRole("button", { name: "Back to Try" }).tap();
    await viewer.waitFor({ state: "detached" });
    await page.getByTestId("phone-try").waitFor();
    assert.equal(await page.evaluate(() => Boolean(history.state?.phoneTryViewer)), false);

    // Next system Back must leave /?team=alpha straight back to the prior entry
    await page.goBack();
    await page.waitForFunction(() => location.pathname === "/__fixture/preview.html");
  });
});

test("P2 fix 3b: leaving Try tab with viewer open removes phoneTryViewer history entry", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPhone(openPage, baseUrl, { path: "/?team=alpha" });
    await page.evaluate(url => {
      history.replaceState({ sentinel: "prior" }, "", `${url}/__fixture/preview.html`);
      history.pushState({ sentinel: "app" }, "", `${url}/?team=alpha`);
    }, baseUrl);
    await page.reload();
    await page.getByTestId("phone-home").waitFor();

    await page.locator("#shell-v2-phone-tab-try").tap();
    const card = page.getByTestId("phone-try-card").first();
    await card.waitFor();
    await card.getByRole("button", { name: /Try HUD layout pass/ }).tap();
    const viewer = page.getByTestId("phone-try-viewer");
    await viewer.waitFor();
    assert.equal(await page.evaluate(() => Boolean(history.state?.phoneTryViewer)), true);

    // Leave Try tab while viewer is still open
    await page.locator("#shell-v2-phone-tab-home").tap();
    await page.getByTestId("phone-home").waitFor();
    await page.waitForFunction(() => !history.state?.phoneTryViewer);

    // Next system Back must jump straight to prior entry (no dead viewer entry)
    await page.goBack();
    await page.waitForFunction(() => location.pathname === "/__fixture/preview.html");
  });
});

test("P2 fix 5: unsafe link schemes are never opened; single-slash paths open sandboxed without allow-same-origin", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const now = new Date().toISOString();
    const digest = {
      since: new Date(Date.now() - 86_400_000).toISOString(),
      generatedAt: now,
      studioBudget: null,
      registryFault: null,
      projects: [{
        projectId: "alpha",
        name: "Alpha Game",
        playable: [
          { kind: "playtest", label: "JS exploit", href: "javascript:alert(1)" },
          { kind: "playtest", label: "Data exploit", href: "data:text/html,<script>alert(1)</script>" },
          { kind: "playtest", label: "Protocol relative", href: "//evil.example/frame" },
          { kind: "playtest", label: "Backslash relative", href: "/\\evil.example/frame" },
          { kind: "storybook", label: "Safe local path", href: "/__fixture/preview.html" },
        ],
        changes: [],
        decisions: { openCount: 0, recentCount: 0 },
        status: { posture: "push", asleep: false, held: false, blockedCount: 0, running: true, budgetTracked: false, budget: "untracked", stoppedAtBudget: null },
      }],
    };
    const { page } = await openPhone(openPage, baseUrl, { digest });
    // Home omits unsafe items; only Safe local path counts
    await page.getByTestId("phone-home-try").getByText("Safe local path").waitFor();
    assert.equal(await page.getByTestId("phone-home-kpi-try").locator(".phone-home-kpi-num").innerText(), "1");
    assert.equal(await page.getByTestId("phone-home-try").getByText("JS exploit").count(), 0);

    // Try tab uses the same safeTryHref filter as Home: unsafe items are omitted completely
    await page.locator("#shell-v2-phone-tab-try").tap();
    await page.getByTestId("phone-try").waitFor();
    await page.getByTestId("phone-try-card").filter({ hasText: "Safe local path" }).waitFor();
    assert.equal(await page.getByTestId("phone-try-card").count(), 1);
    assert.equal(await page.getByTestId("phone-try-card").filter({ hasText: "JS exploit" }).count(), 0);
    assert.equal(await page.getByTestId("phone-try-card").filter({ hasText: "Protocol relative" }).count(), 0);
    assert.equal(await page.locator('a[href^="javascript:"], a[href^="data:"], a[href^="//"], iframe[src^="javascript:"], iframe[src^="data:"], iframe[src^="//"]').count(), 0);

    // Safe single-slash path opens in sandboxed iframe WITHOUT allow-same-origin
    await page.getByTestId("phone-try-card").filter({ hasText: "Safe local path" }).getByRole("button", { name: /Try Safe local path/ }).tap();
    const viewer = page.getByTestId("phone-try-viewer");
    await viewer.waitFor();
    const iframe = viewer.locator("iframe");
    await iframe.waitFor();
    assert.equal(await iframe.getAttribute("src"), "/__fixture/preview.html");
    const sandbox = await iframe.getAttribute("sandbox");
    assert.ok(sandbox && !sandbox.includes("allow-same-origin"), `sandbox must not include allow-same-origin, got: ${sandbox}`);
    assert.equal(await viewer.locator("a").getAttribute("href"), "/__fixture/preview.html");
  });
});

test("P2 fix 6 & 7: cross-project Home launch opens target project viewer and 360x640 viewer header stays compact", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPhone(openPage, baseUrl, {
      path: "/?team=alpha",
      viewport: { width: 360, height: 640 },
      digest: async r => {
        const u = new URL(r.request().url());
        if (u.searchParams.get("project") === "beta") {
          await new Promise(res => setTimeout(res, 150));
        }
        return r.fulfill({ json: makeReturnDigest(baseUrl) });
      },
    });
    await page.getByTestId("phone-home").waitFor();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "home-360x640.png") });

    // Launch Beta Tool item while currently on Alpha Game
    await page.getByRole("button", { name: "Try Search bar polish in Beta Tool" }).tap();
    const viewer = page.getByTestId("phone-try-viewer");
    await viewer.waitFor();
    assert.match(await page.getByTestId("phone-squad-pill").innerText(), /Beta Tool/);
    assert.match(await viewer.locator(".phone-try-viewer-title").innerText(), /Search bar polish/);

    // Compact header at 360x640: iframe stage gets majority of body height, zero overflow, >= 44px buttons
    const metrics = await page.evaluate(() => {
      const vw = innerWidth;
      const bar = document.querySelector(".phone-try-viewer-bar").getBoundingClientRect();
      const stage = document.querySelector(".phone-try-stage").getBoundingClientRect();
      const back = document.querySelector(".phone-try-viewer-back").getBoundingClientRect();
      const ext = document.querySelector(".phone-try-viewer-ext").getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth - vw,
        barH: bar.height,
        stageH: stage.height,
        backW: back.width,
        backH: back.height,
        extW: ext.width,
        extH: ext.height,
      };
    });
    assert.equal(metrics.overflow, 0);
    assert.ok(metrics.backW >= 44 && metrics.backH >= 44, JSON.stringify(metrics));
    assert.ok(metrics.extW >= 44 && metrics.extH >= 44, JSON.stringify(metrics));
    assert.ok(metrics.barH <= 56, `compact viewer header expected <= 56px, got ${metrics.barH}`);
    assert.ok(metrics.stageH >= 320, `framed page should get generous room at 360x640, got ${metrics.stageH}px`);
    if (SHOTS) {
      await page.screenshot({ path: join(SHOTS, "viewer-360x640.png") });
      await viewer.getByRole("button", { name: "Back to Try" }).tap();
      await page.getByTestId("phone-try").waitFor();
      await page.screenshot({ path: join(SHOTS, "try-360x640.png") });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(100);
      await page.screenshot({ path: join(SHOTS, "try-390x844.png") });
      await page.locator("#shell-v2-phone-tab-home").tap();
      await page.getByTestId("phone-home").waitFor();
      await page.waitForTimeout(100);
      await page.screenshot({ path: join(SHOTS, "home-390x844.png") });
      await page.locator("#shell-v2-phone-tab-try").tap();
      await page.getByTestId("phone-try-card").first().getByRole("button", { name: /Try/ }).tap();
      await page.getByTestId("phone-try-viewer").waitFor();
      await page.waitForTimeout(100);
      await page.screenshot({ path: join(SHOTS, "viewer-390x844.png") });
    }
  });
});

test("P2 item 1: Try list keeps scroll place and restores focus on Back button, browser Back, and removed item; hidden list is inert", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const now = new Date().toISOString();
    const previewUrl = `${baseUrl}/__fixture/preview.html`;
    const makeItems = (excludeIds = []) => Array.from({ length: 8 }, (_, idx) => {
      const n = idx + 1;
      const versionId = `pv_scroll0${n}`;
      return {
        kind: "version",
        versionId,
        label: `Build ${n} preview`,
        status: "ready",
        createdAt: now,
        href: previewUrl,
        noteCount: n % 3 === 0 ? 1 : 0,
        reviewPosition: null,
        contextRefs: [],
        evidence: [],
        verdicts: [],
        rejectHistory: [],
      };
    }).filter(item => !excludeIds.includes(item.versionId));

    const makeDigest = (excludeIds = []) => ({
      since: new Date(Date.now() - 86_400_000).toISOString(),
      generatedAt: now,
      studioBudget: null,
      registryFault: null,
      projects: [{
        projectId: "alpha",
        name: "Alpha Game",
        playable: makeItems(excludeIds),
        changes: [],
        decisions: { openCount: 0, recentCount: 0 },
        status: { posture: "push", asleep: false, held: false, blockedCount: 0, running: true, budgetTracked: false, budget: "untracked", stoppedAtBudget: null },
      }],
    });

    let dropCard6 = false;
    let releaseDelayedRefresh = null;
    let refreshRequested = false;

    const { page } = await openPhone(openPage, baseUrl, {
      path: "/?team=alpha",
      viewport: { width: 390, height: 640 },
      digest: async r => {
        const u = new URL(r.request().url());
        if (dropCard6 && u.searchParams.get("project") === "alpha") {
          refreshRequested = true;
          await new Promise(res => { releaseDelayedRefresh = res; });
          return r.fulfill({ json: makeDigest(["pv_scroll06"]) });
        }
        return r.fulfill({ json: makeDigest() });
      },
    });

    await page.locator("#shell-v2-phone-tab-try").tap();
    const list = page.getByTestId("phone-try");
    await list.waitFor();
    await page.locator('[data-try-key="pv_scroll08"]').waitFor();

    // Scroll down to card 6
    const card6 = page.locator('[data-try-key="pv_scroll06"]');
    const scrollBefore = await list.evaluate(el => {
      const target = el.querySelector('[data-try-key="pv_scroll06"]');
      target.scrollIntoView({ block: "center" });
      return el.scrollTop;
    });
    assert.ok(scrollBefore > 100, `expected scrolled Try list > 100px, got ${scrollBefore}`);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "try-scroll-before.png") });

    // Open viewer for card 6
    await card6.getByRole("button", { name: "Try Build 6 preview" }).tap();
    const viewer = page.getByTestId("phone-try-viewer");
    await viewer.waitFor();

    // Hidden list must not be focusable or read out
    const hiddenCheck = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="phone-try"]');
      const btn = el?.querySelector('[data-try-open]');
      btn?.focus();
      return {
        hidden: el?.hasAttribute("hidden") ?? false,
        inert: el?.hasAttribute("inert") ?? false,
        ariaHidden: el?.getAttribute("aria-hidden"),
        display: el ? getComputedStyle(el).display : null,
        focusInsideHidden: Boolean(el && el.contains(document.activeElement)),
      };
    });
    assert.deepEqual(hiddenCheck, {
      hidden: true,
      inert: true,
      ariaHidden: "true",
      display: "none",
      focusInsideHidden: false,
    });
    assert.equal(await page.getByRole("button", { name: "Try Build 6 preview" }).count(), 0);

    // 1) In-app Back button keeps scroll position and focuses card 6's Try it button
    await viewer.getByRole("button", { name: "Back to Try" }).tap();
    await viewer.waitFor({ state: "detached" });
    await list.waitFor();
    const afterBack = await list.evaluate(el => ({
      scrollTop: el.scrollTop,
      focusedKey: document.activeElement?.closest("[data-try-key]")?.getAttribute("data-try-key") ?? null,
      focusedOpen: document.activeElement?.hasAttribute("data-try-open") ?? false,
    }));
    assert.ok(Math.abs(afterBack.scrollTop - scrollBefore) <= 2, `scroll jumped after Back button: before=${scrollBefore}, after=${afterBack.scrollTop}`);
    assert.equal(afterBack.focusedKey, "pv_scroll06");
    assert.equal(afterBack.focusedOpen, true);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "try-scroll-after-back.png") });

    // 2) Browser Back keeps scroll position and focuses card 6's Try it button
    await card6.getByRole("button", { name: "Try Build 6 preview" }).tap();
    await viewer.waitFor();
    await page.goBack();
    await viewer.waitFor({ state: "detached" });
    await list.waitFor();
    const afterGoBack = await list.evaluate(el => ({
      scrollTop: el.scrollTop,
      focusedKey: document.activeElement?.closest("[data-try-key]")?.getAttribute("data-try-key") ?? null,
      focusedOpen: document.activeElement?.hasAttribute("data-try-open") ?? false,
    }));
    assert.ok(Math.abs(afterGoBack.scrollTop - scrollBefore) <= 2, `scroll jumped after browser Back: before=${scrollBefore}, after=${afterGoBack.scrollTop}`);
    assert.equal(afterGoBack.focusedKey, "pv_scroll06");
    assert.equal(afterGoBack.focusedOpen, true);

    // 3) Judged item leaves the list while viewer is open: keeps scroll place and focuses nearest neighbour (Build 7)
    dropCard6 = true;
    await page.getByRole("button", { name: "Refresh" }).tap();
    await page.waitForFunction(() => true);
    for (let i = 0; i < 50 && !refreshRequested; i++) await page.waitForTimeout(20);
    assert.equal(refreshRequested, true, "delayed refresh should be in flight");
    // Refresh sits at the top of the list so tapping it scrolls to 0; return to scrollBefore before tapping card 6.
    const scrollBeforeRemoved = await list.evaluate(el => {
      el.querySelector('[data-try-key="pv_scroll06"]')?.scrollIntoView({ block: "center" });
      return el.scrollTop;
    });
    assert.ok(Math.abs(scrollBeforeRemoved - scrollBefore) <= 2, `re-centered card 6 moved: before=${scrollBefore}, got=${scrollBeforeRemoved}`);
    await card6.getByRole("button", { name: "Try Build 6 preview" }).tap();
    await viewer.waitFor();
    releaseDelayedRefresh();
    await viewer.waitFor({ state: "detached" });
    await list.waitFor();
    await page.locator('[data-try-key="pv_scroll06"]').waitFor({ state: "detached" });
    const afterRemoved = await list.evaluate(el => ({
      scrollTop: el.scrollTop,
      maxScroll: Math.max(0, el.scrollHeight - el.clientHeight),
      focusedKey: document.activeElement?.closest("[data-try-key]")?.getAttribute("data-try-key") ?? null,
      focusedOpen: document.activeElement?.hasAttribute("data-try-open") ?? false,
    }));
    const expectedScroll = Math.min(scrollBefore, afterRemoved.maxScroll);
    assert.ok(Math.abs(afterRemoved.scrollTop - expectedScroll) <= 2, `scroll jumped when item left list: expected~${expectedScroll}, got=${afterRemoved.scrollTop}`);
    assert.equal(afterRemoved.focusedKey, "pv_scroll07", "focus should move to nearest neighbour card");
    assert.equal(afterRemoved.focusedOpen, true);
  });
});

test("P2 item 4: Try tab shows same count badge as Home, updates when kept, hides at 0, and loads on Chat tab", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    // 1) Home says 3 waiting for you to try -> Try tab badge shows 3, decrements when kept
    const { page } = await openPhone(openPage, baseUrl, {
      onAgentInput: r => r.fulfill({ json: { ok: true } }),
    });
    await page.getByTestId("phone-home-kpi-try").getByText("3").waitFor();
    const tryBadge = page.locator("#shell-v2-phone-tab-try .shell-v2-decide-count");
    await tryBadge.waitFor();
    assert.equal(await tryBadge.innerText(), "3");
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "try-badge-3.png") });

    // Mark one item good on Try -> badge drops to 2 immediately and matches Home
    await page.locator("#shell-v2-phone-tab-try").tap();
    const playtestCard = page.getByTestId("phone-try-card").filter({ hasText: "Menu redesign preview" });
    await playtestCard.waitFor();
    await playtestCard.getByRole("button", { name: "It's good" }).tap();
    await playtestCard.getByRole("button", { name: "Yes, it's good" }).tap();
    await playtestCard.getByTestId("phone-try-kept").waitFor();
    assert.equal(await tryBadge.innerText(), "2");
    await page.locator("#shell-v2-phone-tab-home").tap();
    await page.getByTestId("phone-home-kpi-try").getByText("2", { exact: true }).waitFor();
    await page.close();

    // 2) At 0 items -> Try tab badge is hidden
    const empty = await openPhone(openPage, baseUrl, { digest: makeReturnDigest(baseUrl, { empty: true }) });
    await empty.page.getByText("Nothing ready to try yet.").waitFor();
    assert.equal(await empty.page.getByTestId("phone-home-kpi-try").locator(".phone-home-kpi-num").innerText(), "0");
    assert.equal(await empty.page.locator("#shell-v2-phone-tab-try .shell-v2-decide-count").count(), 0);
    await empty.page.close();

    // 3) Starting directly on Chat tab still fetches the Try badge count
    const chat = await openPhone(openPage, baseUrl, { path: "/?team=alpha&agent=worker-alpha-1" });
    await chat.page.getByTestId("phone-worker-head").waitFor();
    const chatTryBadge = chat.page.locator("#shell-v2-phone-tab-try .shell-v2-decide-count");
    await chatTryBadge.waitFor();
    assert.equal(await chatTryBadge.innerText(), "3");
    await chat.page.close();
  });
});
