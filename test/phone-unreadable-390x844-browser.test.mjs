// idea-4904 / idea-4906 / rn-c85c2cceb310: Exercise REAL PhoneCockpit + chatAskStore + useCockpitAttention + ShellV2PhoneHome at 390x844.
// Proves end-to-end unreadable attribution through GET /__vibesquad/decisions -> chatAskStore -> attention -> PhoneCockpit -> ShellV2PhoneHome:
// 1. Alpha unreadable (0 known), Beta healthy 0 -> Beta stays "0 need you", Alpha "Count unavailable", global KPI & Needs tab stay unknown ("—").
// 2. Multiple unreadables: Alpha 2 unreadable (1 known ask), Beta healthy 0 -> Alpha "1+ need you", Beta "0 need you", global KPI & Needs tab "1+" / "2 chats unreadable".
// 3. Multiple projects unreadable: Alpha 1 unreadable (1 known ask), Beta 2 unreadable (0 known) -> Alpha "1+ need you", Beta "Count unavailable", global "1+" / "3 chats unreadable".
// 4. Absent attribution (omitted chatAsksUnreadableByProject) and partial attribution (global 2, only alpha: 1) -> Beta conservatively shows "Count unavailable".
// 5. Recovery (chatAsksUnreadable: 0, chatAsksUnreadableByProject: {}) -> KPI "0", Needs tab cleared, both Alpha and Beta "0 need you".
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const ANDROID_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36";

const TEAMS = [
  {
    id: "alpha",
    name: "Alpha",
    color: "#9b72e8",
    paths: ["Alpha"],
    lanes: [{ id: "hub", name: "Overlord", hub: true, paths: ["Alpha"] }],
  },
  {
    id: "beta",
    name: "Beta",
    color: "#4da3ff",
    paths: ["Beta"],
    lanes: [{ id: "hub", name: "Overlord", hub: true, paths: ["Beta"] }],
  },
];

const AGENTS = [
  {
    id: "rn-alpha-lead",
    title: "Overlord",
    status: "idle",
    createdAt: "2026-12-31T03:00:00.000Z",
    model: "claude-opus-4-6",
    cwd: "/workspace/Alpha",
    provider: "claude",
    labels: { team: "alpha", lane: "hub", role: "lead", ord: "1" },
  },
  {
    id: "rn-beta-lead",
    title: "Overlord",
    status: "idle",
    createdAt: "2026-12-31T03:00:00.000Z",
    model: "claude-opus-4-6",
    cwd: "/workspace/Beta",
    provider: "claude",
    labels: { team: "beta", lane: "hub", role: "lead", ord: "1" },
  },
];

const ALPHA_DECISION = {
  id: "ny-alpha-1",
  squad: "alpha",
  squadName: "Alpha",
  lane: "hub",
  ask: "Ship Alpha change?",
  decides: "Releases Alpha build",
  lean: "Ship it",
  alts: ["Hold it"],
  gate: "none",
  kind: "yesno",
  ts: Date.parse("2026-12-31T18:00:00.000Z"),
  askerId: "rn-alpha-lead",
  asker: { id: "rn-alpha-lead", title: "Overlord", status: "idle" },
};

function makeRoutes(getDecisionsPayload) {
  return [
    ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4904-phone", teams: TEAMS, folders: [] } })],
    [/\/__vibesquad\//, async (route) => {
      const url = new URL(route.request().url());
      const { pathname } = url;
      if (pathname.endsWith("/me")) return route.fulfill({ json: { role: "owner", name: "Alex" } });
      if (pathname.endsWith("/settings")) return route.fulfill({ json: { ok: true, settings: { userName: "Alex" } } });
      if (pathname.endsWith("/return-digest")) {
        return route.fulfill({
          json: {
            ok: true,
            generatedAt: "2026-12-31T19:00:00.000Z",
            projects: TEAMS.map((t) => ({ projectId: t.id, name: t.name, playable: [] })),
          },
        });
      }
      if (pathname.endsWith("/runner/agents")) {
        const archived = url.searchParams.get("archived") === "1";
        return route.fulfill({ json: { enabled: true, agents: archived ? [] : AGENTS } });
      }
      if (pathname.endsWith("/health")) return route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } });
      if (pathname.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true } });
      if (pathname.endsWith("/first-run/status")) return route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } });
      if (pathname.endsWith("/log")) return route.fulfill({ json: [] });
      if (pathname.endsWith("/decisions")) {
        return route.fulfill({ json: getDecisionsPayload() });
      }
      if (pathname.endsWith("/proposals/find")) {
        return route.fulfill({ json: { ok: true, items: [], complete: true, skippedLanes: [] } });
      }
      if (pathname.endsWith("/proposals/stages")) return route.fulfill({ json: { ok: true, stages: {} } });
      if (pathname.includes("/scheduler/")) return route.fulfill({ json: { ok: true, projects: {}, work: [], events: [], pending: {} } });
      if (pathname.endsWith("/leave")) return route.fulfill({ json: { ok: true, projects: [] } });
      if (pathname.includes("/conference/")) return route.fulfill({ json: { ok: true, rooms: [] } });
      if (pathname.includes("/council/")) return route.fulfill({ json: { ok: true, preamble: "", limits: {}, seats: [], asks: [] } });
      return route.fulfill({ json: { ok: true } });
    }],
  ];
}

async function readHomeSnapshot(page) {
  return page.evaluate(() => {
    const kpi = document.querySelector('[data-testid="phone-home-kpi-decide"]');
    const kpiNum = kpi?.querySelector(".phone-home-kpi-num")?.textContent?.trim() ?? null;
    const kpiTone = kpi?.getAttribute("data-tone") ?? null;
    const kpiUnknown = kpi?.getAttribute("data-unknown") ?? null;
    const needsTab = document.querySelector("#shell-v2-phone-tab-needs");
    const needsTabAria = needsTab?.getAttribute("aria-label") ?? null;
    const needsTabBadge = needsTab?.querySelector(".shell-v2-decide-count")?.textContent?.trim() ?? null;
    const projects = {};
    for (const card of document.querySelectorAll(".phone-home-project-card")) {
      const name = card.querySelector(".phone-home-project-name")?.textContent?.trim().toLowerCase() ?? "";
      const span = card.querySelector('[data-testid="phone-home-project-needs"]');
      projects[name] = {
        text: span?.textContent?.trim() ?? null,
        state: span?.getAttribute("data-state") ?? null,
      };
    }
    return { kpiNum, kpiTone, kpiUnknown, needsTabAria, needsTabBadge, projects };
  });
}

async function triggerDecisionsRefresh(page) {
  const prevCount = await page.evaluate(() => window.__decisionsCalls ?? 0);
  await page.locator("#shell-v2-phone-tab-needs").click();
  await page.getByTestId("boring-decision-refresh").waitFor({ state: "visible" });
  await page.getByTestId("boring-decision-refresh").click();
  await page.waitForFunction((n) => (window.__decisionsCalls ?? 0) > n, prevCount);
  await page.waitForTimeout(150);
  await page.locator("#shell-v2-phone-tab-home").click();
  await page.getByTestId("phone-home").waitFor({ state: "visible" });
  await page.waitForTimeout(150);
}

async function assertCountUnavailableReadableNoOverflow(page, label, expectedSelectors) {
  const report = await page.evaluate((selectors) => {
    const vw = window.innerWidth;
    const docOverflowX = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
    const docScrollWidth = document.documentElement.scrollWidth;
    const docClientWidth = document.documentElement.clientWidth;

    const findVisibleMatches = (selector) => {
      const nodes = [];
      for (const el of document.querySelectorAll(selector)) {
        const text = (el.textContent ?? "").trim();
        if (!text.includes("Count unavailable")) continue;
        nodes.push(el);
      }
      return nodes;
    };

    const issues = [];
    const checked = [];
    const seen = new Set();

    const targets = [];
    for (const sel of selectors) {
      const matches = findVisibleMatches(sel);
      if (matches.length === 0) issues.push(`missing visible "Count unavailable" for selector: ${sel}`);
      for (const el of matches) {
        if (!seen.has(el)) {
          seen.add(el);
          targets.push({ sel, el });
        }
      }
    }

    for (const { sel, el } of targets) {
      el.scrollIntoView({ block: "center", inline: "nearest" });
      const rect = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const text = (el.textContent ?? "").trim();
      const entry = {
        sel,
        text,
        rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
        color: cs.color,
        whiteSpace: cs.whiteSpace,
        textOverflow: cs.textOverflow,
      };
      checked.push(entry);

      if (rect.width <= 0 || rect.height <= 0) issues.push(`${sel}: zero size box`);
      if (cs.visibility === "hidden" || Number.parseFloat(cs.opacity) <= 0) issues.push(`${sel}: hidden or transparent`);
      if (cs.textOverflow === "ellipsis") issues.push(`${sel}: uses text-overflow: ellipsis`);
      if (cs.webkitLineClamp && cs.webkitLineClamp !== "none") issues.push(`${sel}: uses line-clamp (${cs.webkitLineClamp})`);

      const range = document.createRange();
      range.selectNodeContents(el);
      const textRects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
      if (textRects.length === 0) issues.push(`${sel}: no rendered text client rects`);
      for (const tr of textRects) {
        if (tr.left < -1 || tr.right > vw + 1) {
          issues.push(`${sel}: text rect [${tr.left.toFixed(1)}, ${tr.right.toFixed(1)}] overflows viewport width ${vw}`);
        }
      }

      // Check ancestor containers that clip overflow or form the card/KPI boundary.
      let cur = el;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        const curCs = getComputedStyle(cur);
        const curRect = cur.getBoundingClientRect();
        const isBoundary = cur.matches?.(".phone-home-kpi, .phone-home-project-card, .phone-home-card-body, .phone-home-kpi-strip");
        const clipsX = curCs.overflowX === "hidden" || curCs.overflowX === "clip" || curCs.overflow === "hidden" || curCs.overflow === "clip";
        const clipsY = curCs.overflowY === "hidden" || curCs.overflowY === "clip" || curCs.overflow === "hidden" || curCs.overflow === "clip";
        if (clipsX && cur.scrollWidth > cur.clientWidth + 1) {
          issues.push(`${sel}: ancestor ${cur.tagName}.${cur.className} clips X (${cur.scrollWidth} > ${cur.clientWidth})`);
        }
        if (clipsY && cur.scrollHeight > cur.clientHeight + 1) {
          issues.push(`${sel}: ancestor ${cur.tagName}.${cur.className} clips Y (${cur.scrollHeight} > ${cur.clientHeight})`);
        }
        if (isBoundary) {
          for (const tr of textRects) {
            if (tr.left < curRect.left - 1 || tr.right > curRect.right + 1) {
              issues.push(`${sel}: text rect [${tr.left.toFixed(1)}, ${tr.right.toFixed(1)}] overflows boundary ${cur.className} [${curRect.left.toFixed(1)}, ${curRect.right.toFixed(1)}]`);
            }
            if (tr.top < curRect.top - 1 || tr.bottom > curRect.bottom + 1) {
              issues.push(`${sel}: text rect Y [${tr.top.toFixed(1)}, ${tr.bottom.toFixed(1)}] overflows boundary ${cur.className} [${curRect.top.toFixed(1)}, ${curRect.bottom.toFixed(1)}]`);
            }
          }
        }
        cur = cur.parentElement;
      }
    }

    if (docOverflowX) {
      issues.push(`document horizontal overflow: scrollWidth=${docScrollWidth} > clientWidth=${docClientWidth}`);
    }
    return { theme: document.documentElement.dataset.theme ?? null, checked, issues };
  }, expectedSelectors);

  assert.deepEqual(report.issues, [], `${label} (${report.theme}): Count unavailable overflow/truncation issues: ${JSON.stringify(report.issues)} | checked=${JSON.stringify(report.checked)}`);
  return report;
}

for (const theme of ["dark", "light"]) {
  test(`phone 390x844 ${theme} real PhoneCockpit + chatAskStore: per-project unreadable attribution, multiple unreadables, absent/partial fallback, recovery, and Count unavailable layout`, { skip, timeout: 120_000 }, async (t) => {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      let payload = {
        ok: true,
        items: [],
        count: 0,
        superseded: [],
        chatAsks: [],
        chatAsksOk: true,
        chatAsksUnreadable: 1,
        chatAsksUnreadableByProject: { alpha: 1 },
        agentsOk: true,
        generatedAt: "2026-12-31T19:00:00.000Z",
      };

      const { page } = await openPage({
        url: null,
        contextOptions: {
          viewport: { width: 390, height: 844 },
          deviceScaleFactor: 2,
          colorScheme: theme,
          hasTouch: true,
          isMobile: true,
          userAgent: ANDROID_UA,
        },
        defaultTimeout: 12_000,
        initScript: `
          for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"], ["vs.prefs.v1", ${JSON.stringify(JSON.stringify({ "app.theme": theme }))}]]) localStorage.setItem(k, v);
          window.__decisionsCalls = 0;
          const origFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const res = await origFetch(input, init);
            const urlStr = typeof input === "string" ? input : input?.url || "";
            if (urlStr.includes("/__vibesquad/decisions")) window.__decisionsCalls++;
            return res;
          };
          window.EventSource = class {
            constructor() {
              window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
              setTimeout(() => {
                this.onopen?.();
                window.__emitRunner({ kind: "roster", agents: ${JSON.stringify(AGENTS)} });
              }, 0);
            }
            close() {}
          };
        `,
        routeHandlers: makeRoutes(() => payload),
      });

      await page.goto(`${baseUrl}/?team=alpha`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("phone-cockpit").waitFor();
      await page.locator("#shell-v2-phone-tab-home").click();
      await page.getByTestId("phone-home").waitFor();
      await page.waitForFunction(() => (window.__decisionsCalls ?? 0) >= 1);
      await page.waitForTimeout(250);

      const appliedTheme = await page.evaluate(() => document.documentElement.dataset.theme ?? null);
      assert.equal(appliedTheme, theme, `expected document data-theme=${theme}`);

      // 1. Alpha unreadable (0 known), Beta healthy 0
      const s1 = await readHomeSnapshot(page);
      assert.equal(s1.kpiNum, "—", "s1: global KPI stays unknown dash");
      assert.equal(s1.kpiTone, "unknown", "s1: global KPI tone is unknown");
      assert.equal(s1.needsTabBadge, "—", "s1: bottom tab badge stays unknown dash");
      assert.equal(s1.needsTabAria, "Needs you, count unavailable", "s1: bottom tab aria stays unavailable");
      assert.deepEqual(s1.projects.alpha, { text: "Count unavailable", state: "unknown" }, "s1: alpha is unknown");
      assert.deepEqual(s1.projects.beta, { text: "0 need you", state: "idle" }, "s1: healthy beta keeps visible 0");
      await assertCountUnavailableReadableNoOverflow(page, `s1-${theme}`, [
        '[data-testid="phone-home-kpi-decide"] .vs-unknown',
        '[data-testid="phone-home-project-needs"]',
      ]);

      // 2. Multiple unreadables in Alpha (2 unreadable, 1 known ask), Beta healthy 0
      payload = {
        ...payload,
        items: [ALPHA_DECISION],
        count: 1,
        chatAsksUnreadable: 2,
        chatAsksUnreadableByProject: { alpha: 2 },
      };
      await triggerDecisionsRefresh(page);
      const s2 = await readHomeSnapshot(page);
      assert.equal(s2.kpiNum, "1+", "s2: global KPI shows partial 1+");
      assert.equal(s2.needsTabBadge, "1+", "s2: bottom tab shows partial 1+");
      assert.equal(s2.needsTabAria, "Needs you, 1+ open, 2 chats unreadable", "s2: bottom tab aria reports 2 chats unreadable");
      assert.deepEqual(s2.projects.alpha, { text: "1+ need you", state: "attn" }, "s2: alpha shows 1+ need you");
      assert.deepEqual(s2.projects.beta, { text: "0 need you", state: "idle" }, "s2: healthy beta keeps visible 0");

      // 3. Multiple projects unreadable: Alpha 1 (1 known), Beta 2 (0 known) -> total 3 unreadable
      payload = {
        ...payload,
        items: [ALPHA_DECISION],
        count: 1,
        chatAsksUnreadable: 3,
        chatAsksUnreadableByProject: { alpha: 1, beta: 2 },
      };
      await triggerDecisionsRefresh(page);
      const s3 = await readHomeSnapshot(page);
      assert.equal(s3.kpiNum, "1+", "s3: global KPI shows partial 1+");
      assert.equal(s3.needsTabBadge, "1+", "s3: bottom tab shows partial 1+");
      assert.equal(s3.needsTabAria, "Needs you, 1+ open, 3 chats unreadable", "s3: bottom tab aria reports 3 chats unreadable");
      assert.deepEqual(s3.projects.alpha, { text: "1+ need you", state: "attn" }, "s3: alpha shows 1+ need you");
      assert.deepEqual(s3.projects.beta, { text: "Count unavailable", state: "unknown" }, "s3: beta shows Count unavailable");
      await assertCountUnavailableReadableNoOverflow(page, `s3-${theme}`, [
        '[data-testid="phone-home-project-needs"]',
      ]);

      // 4a. Absent attribution -> conservative unknown on Beta
      payload = {
        ok: true,
        items: [ALPHA_DECISION],
        count: 1,
        superseded: [],
        chatAsks: [],
        chatAsksOk: true,
        chatAsksUnreadable: 1,
        agentsOk: true,
        generatedAt: "2026-12-31T19:01:00.000Z",
      };
      await triggerDecisionsRefresh(page);
      const s4a = await readHomeSnapshot(page);
      assert.equal(s4a.kpiNum, "1+", "s4a: global KPI remains partial 1+");
      assert.deepEqual(s4a.projects.alpha, { text: "1+ need you", state: "attn" }, "s4a: alpha remains 1+");
      assert.deepEqual(s4a.projects.beta, { text: "Count unavailable", state: "unknown" }, "s4a: absent attribution keeps beta conservative unknown");

      // 4b. Partial attribution (global 2, only alpha: 1 attributed) -> conservative unknown on Beta
      payload = {
        ...payload,
        chatAsksUnreadable: 2,
        chatAsksUnreadableByProject: { alpha: 1 },
      };
      await triggerDecisionsRefresh(page);
      const s4b = await readHomeSnapshot(page);
      assert.equal(s4b.kpiNum, "1+", "s4b: global KPI remains partial 1+");
      assert.deepEqual(s4b.projects.alpha, { text: "1+ need you", state: "attn" }, "s4b: alpha remains 1+");
      assert.deepEqual(s4b.projects.beta, { text: "Count unavailable", state: "unknown" }, "s4b: partial attribution keeps beta conservative unknown");

      // 5. Recovery: unreadable clears to 0
      payload = {
        ok: true,
        items: [],
        count: 0,
        superseded: [],
        chatAsks: [],
        chatAsksOk: true,
        chatAsksUnreadable: 0,
        chatAsksUnreadableByProject: {},
        agentsOk: true,
        generatedAt: "2026-12-31T19:02:00.000Z",
      };
      await triggerDecisionsRefresh(page);
      const s5 = await readHomeSnapshot(page);
      assert.equal(s5.kpiNum, "0", "s5: global KPI recovers to 0");
      assert.equal(s5.kpiTone, "pink", "s5: global KPI tone recovers from unknown");
      assert.equal(s5.needsTabBadge, null, "s5: bottom tab badge clears");
      assert.equal(s5.needsTabAria, null, "s5: bottom tab aria clears");
      assert.deepEqual(s5.projects.alpha, { text: "0 need you", state: "idle" }, "s5: alpha recovers to 0 need you");
      assert.deepEqual(s5.projects.beta, { text: "0 need you", state: "idle" }, "s5: beta stays 0 need you");
    });
  });
}
