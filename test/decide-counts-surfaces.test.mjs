// SSR unit tests for decision-count surfaces across unknown, zero, known, and partial-unreadable states.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";

globalThis.document = {
  addEventListener() {},
  removeEventListener() {},
  documentElement: { dataset: {}, getAttribute: () => null, style: { setProperty() {} } },
};
globalThis.localStorage = { getItem: () => null };
after(() => { delete globalThis.document; delete globalThis.localStorage; });

const vite = await createServer({
  configFile: false,
  cacheDir: process.env.TMPDIR,
  plugins: [react(), {
    name: "stub-browser-terminal",
    transform(_source, id) {
      if (id.endsWith("/src/TerminalPanel.tsx")) return "export const TerminalPanel = () => null;";
    },
  }],
  server: { middlewareMode: true, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
});
after(() => vite.close());

const { projectRailItems } = await vite.ssrLoadModule("/src/shellV2ProjectRailLogic.ts");
const { ShellV2ProjectRail } = await vite.ssrLoadModule("/src/ShellV2ProjectRail.tsx");
const { ShellV2DecideSheet } = await vite.ssrLoadModule("/src/ShellV2DecideSheet.tsx");
const { ShellV2PhoneTabs, ShellV2PhoneHome } = await vite.ssrLoadModule("/src/ShellV2PhoneTabs.tsx");
const { BoringStationBar } = await vite.ssrLoadModule("/src/BoringStationBar.tsx");
const { BoringHome, HomeMockView } = await vite.ssrLoadModule("/src/BoringHome.tsx");
const { mergeProposalIncompleteForTeams, recordProposalComplete, registerProposalFetcher, resetProposalStoreForTest, resolveProposalStatus } = await vite.ssrLoadModule("/src/proposalCounts.ts");
const { NeedsCaption } = await vite.ssrLoadModule("/src/FeatureTimelineView.tsx");

const views = [
  { team: { id: "alpha", name: "Alpha", color: "#8b5cf6", lanes: [] }, lanes: [], members: [], running: 0, needsYou: 0 },
  { team: { id: "beta", name: "Beta", color: "#14b8a6", lanes: [] }, lanes: [], members: [], running: 0, needsYou: 0 },
];

test("Solid289 M1: projectRailItems and ShellV2ProjectRail show em-dash and 'Alpha, count unknown' when total is unknown", () => {
  const unknownItems = projectRailItems(views, [], new Map(), null, null);
  assert.equal(unknownItems[0].needsYou, null, "rail project must carry null needsYou when count is unknown, never 0");
  assert.equal(unknownItems[1].needsYou, null);

  const html = renderToStaticMarkup(createElement(ShellV2ProjectRail, {
    projects: unknownItems,
    decideCount: null,
    folders: [],
    activeId: "alpha",
    onProject() {},
    onSettings() {},
    variant: "cockpit",
  }));
  assert.match(html, /aria-label="Alpha, count unknown/, `expected Alpha, count unknown in: ${html}`);
  assert.doesNotMatch(html, /Alpha, 0 need you/, "must never announce 0 need you while unknown");
  assert.match(html, /class="shell-v2-rail-badge" data-unknown="true">—</, "avatar must render grey em-dash badge while unknown");

  const knownItems = projectRailItems(views, [], new Map([["alpha", 3]]), null, 3);
  assert.equal(knownItems[0].needsYou, 3);
  assert.equal(knownItems[1].needsYou, 0);
  const knownHtml = renderToStaticMarkup(createElement(ShellV2ProjectRail, {
    projects: knownItems,
    decideCount: 3,
    folders: [],
    activeId: "alpha",
    onProject() {},
    onSettings() {},
    variant: "cockpit",
  }));
  assert.match(knownHtml, /aria-label="Alpha, 3 need you/);
  assert.match(knownHtml, /class="shell-v2-rail-badge">3</);
});

test("Solid289 m3/m4 & 12: ShellV2DecideSheet sets aria-label, data-unknown, '3+', and grey dash for 0+unreadable", () => {
  const unknownHtml = renderToStaticMarkup(createElement(ShellV2DecideSheet, { count: null }));
  assert.match(unknownHtml, /aria-label="Decide, count unknown"/);
  assert.match(unknownHtml, /class="shell-v2-decide-count" data-unknown="true" aria-hidden="true">—</);

  const partialHtml = renderToStaticMarkup(createElement(ShellV2DecideSheet, { count: 3, unreadable: 1 }));
  assert.match(partialHtml, /aria-label="Decide, 3\+ open, 1 chat unreadable"/);
  assert.match(partialHtml, /class="shell-v2-decide-count" aria-hidden="true">3\+</);

  const zeroPartialHtml = renderToStaticMarkup(createElement(ShellV2DecideSheet, { count: 0, unreadable: 2 }));
  assert.match(zeroPartialHtml, /class="shell-v2-decide-count" data-unknown="true" aria-hidden="true">—</);
  assert.doesNotMatch(zeroPartialHtml, />0\+?</);

  const zeroHtml = renderToStaticMarkup(createElement(ShellV2DecideSheet, { count: 0 }));
  assert.match(zeroHtml, /aria-label="Decide, 0 open"/);
  assert.doesNotMatch(zeroHtml, /shell-v2-decide-count/);
});

test("Solid289 m1/m3/m4 & 12: ShellV2PhoneTabs and ShellV2PhoneHome render accessible unknown and partial states", () => {
  const tabsUnknown = renderToStaticMarkup(createElement(ShellV2PhoneTabs, { active: "Home", onPick() {}, needsCount: null }));
  assert.match(tabsUnknown, /aria-label="Needs you, count unknown"/);
  assert.match(tabsUnknown, /class="shell-v2-decide-count" data-unknown="true" aria-hidden="true">—</);

  const tabsPartial = renderToStaticMarkup(createElement(ShellV2PhoneTabs, { active: "Home", onPick() {}, needsCount: 3, needsUnreadable: 2 }));
  assert.match(tabsPartial, /aria-label="Needs you, 3\+ open, 2 chats unreadable"/);
  assert.match(tabsPartial, />3\+</);

  const tabsKnown = renderToStaticMarkup(createElement(ShellV2PhoneTabs, { active: "Home", onPick() {}, needsCount: 3 }));
  assert.match(tabsKnown, /aria-label="Needs you, 3 open"/);
  assert.match(tabsKnown, />3</);

  const homeUnknown = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
    views,
    current: "alpha",
    counts: new Map(),
    needsTotal: null,
    decisions: [],
    onOpenProject() {},
    onOpenNeeds() {},
    onOpenTryItem() {},
    onOpenTryTab() {},
  }));
  assert.match(homeUnknown, /data-tone="unknown"/);
  assert.match(homeUnknown, /Count unavailable/);
  assert.match(homeUnknown, /aria-label="Can&#x27;t check what needs you in Alpha"/);
  assert.doesNotMatch(homeUnknown, /— need you/);
});

test("Solid289 m3 & 12: BoringStationBar uses data-tone=unknown (not error) and formats partial counts", () => {
  const baseProps = {
    selection: { mode: "home" },
    crumbs: [],
    projectCrumb: false,
    projects: [],
    attentionError: false,
    onDecide() {},
    onSearch() {},
    onUsage() {},
    onSettings() {},
    onProject() {},
    onLane() {},
  };
  const unknownHtml = renderToStaticMarkup(createElement(BoringStationBar, { ...baseProps, attentionCount: null }));
  assert.match(unknownHtml, /data-tone="unknown"/);
  assert.doesNotMatch(unknownHtml, /data-tone="error"/);
  assert.match(unknownHtml, /· —/);

  const partialHtml = renderToStaticMarkup(createElement(BoringStationBar, { ...baseProps, attentionCount: 3, attentionUnreadable: 1 }));
  assert.match(partialHtml, /· 3\+/);

  const zeroPartialHtml = renderToStaticMarkup(createElement(BoringStationBar, { ...baseProps, attentionCount: 0, attentionUnreadable: 1 }));
  assert.match(zeroPartialHtml, /data-tone="unknown"/);
  assert.match(zeroPartialHtml, /· —/);
});

test("bug-4792 addendum: BoringHome and ShellV2PhoneHome check chip + message together across missing, stale, partial, and confirmed zero", () => {
  const baseHome = {
    owner: "you",
    decisions: [],
    attention: [],
    views,
    folders: [],
    projectModel: () => ({ conversations: [], projectErr: false, totalNeedsYou: 0, core: { bugs: { pin: null }, overlord: { status: "idle" }, riffbot: { status: "idle" }, deskWorkers: [] }, hubNeedsYou: 0, deskErr: false }),
    renderDirection: () => null,
    now: Date.parse("2027-01-01T12:00:00.000Z"),
    onOpenAttentionRow() {},
    onOpenDecide() {},
    onOpenProject() {},
    onOpenLane() {},
    onOpenAttention() {},
    onOpenMain() {},
  };
  const basePhone = {
    views,
    current: "alpha",
    counts: new Map(),
    decisions: [],
    onOpenProject() {},
    onOpenNeeds() {},
    onOpenTryItem() {},
    onOpenTryTab() {},
  };
  const states = [
    {
      name: "missing (no snapshot / loading)",
      setup: () => resetProposalStoreForTest(),
      homeProps: { decideCount: null, decideUnreadable: 0, decideCountsByProject: new Map() },
      phoneProps: { needsTotal: null, needsUnreadable: 0, needsIncomplete: true },
      expectClear: false,
      phoneBodyRe: /Checking what needs you…/,
    },
    {
      name: "missing (fallback count 0 with proposalStatus=loading, decideIncomplete omitted)",
      setup: () => resetProposalStoreForTest(),
      homeProps: { decideCount: 0, decideUnreadable: 0, decideCountsByProject: new Map() },
      phoneProps: { needsTotal: 0, needsUnreadable: 0, needsIncomplete: true },
      expectClear: false,
      phoneBodyRe: /Count unavailable — some proposals couldn&#x27;t be checked\./,
    },
    {
      name: "stale (had complete snapshot, then error)",
      setup: () => {
        resetProposalStoreForTest();
        recordProposalComplete("alpha", Date.parse("2027-01-01T11:55:00.000Z"));
        mergeProposalIncompleteForTeams(["alpha", "beta"], {}, true, ["alpha"]);
      },
      homeProps: { decideCount: 0, decideUnreadable: 0, decideIncomplete: true, decideCountsByProject: new Map() },
      phoneProps: { needsTotal: 0, needsUnreadable: 0, needsIncomplete: true },
      expectClear: false,
      phoneBodyRe: /Count unavailable — some proposals couldn&#x27;t be checked\./,
    },
    {
      name: "partial (complete:false with skipped lane)",
      setup: () => {
        resetProposalStoreForTest();
        mergeProposalIncompleteForTeams(["alpha", "beta"], { alpha: ["missing-lane"] }, false, []);
      },
      homeProps: { decideCount: 0, decideUnreadable: 0, decideIncomplete: true, decideCountsByProject: new Map() },
      phoneProps: { needsTotal: 0, needsUnreadable: 0, needsIncomplete: true },
      expectClear: false,
      phoneBodyRe: /Count unavailable — some proposals couldn&#x27;t be checked\./,
    },
    {
      name: "confirmed zero (complete:true with 0 rows)",
      setup: () => {
        resetProposalStoreForTest();
        mergeProposalIncompleteForTeams(["alpha", "beta"], {}, false, []);
      },
      // In SSR, useProposalStatus's server snapshot is always "loading" (fail-closed); BoringAde passes decideIncomplete from live store state.
      homeProps: { decideCount: 0, decideUnreadable: 0, decideIncomplete: false, decideCountsByProject: new Map() },
      phoneProps: { needsTotal: 0, needsUnreadable: 0, needsIncomplete: false },
      expectClear: true,
      phoneBodyRe: /Nothing needs you right now\./,
    },
  ];
  try {
    for (const st of states) {
      st.setup();
      // Desktop Home (classic)
      const homeHtml = renderToStaticMarkup(createElement(BoringHome, { ...baseHome, ...st.homeProps }));
      const [decideCard] = homeHtml.match(/<section[^>]+aria-labelledby="home-decide"[\s\S]*?<\/section>/) ?? [];
      assert.ok(decideCard, `${st.name}: renders desktop Home Decide card`);
      if (st.expectClear) {
        assert.match(decideCard, /title="Open items">0</, `${st.name}: desktop Home chip shows 0`);
        assert.match(decideCard, /Nothing needs you/, `${st.name}: desktop Home body shows Nothing needs you`);
      } else {
        assert.match(decideCard, /title="Count unavailable">Count unavailable</, `${st.name}: desktop Home chip shows Count unavailable`);
        assert.match(decideCard, /Count unavailable — some proposals couldn&#x27;t be checked\./, `${st.name}: desktop Home body shows unavailable message`);
        assert.doesNotMatch(decideCard, /Nothing needs you/, `${st.name}: desktop Home body never says Nothing needs you`);
      }

      // Phone Home (v2)
      const phoneHtml = renderToStaticMarkup(createElement(ShellV2PhoneHome, { ...basePhone, ...st.phoneProps }));
      const [phoneKpi] = phoneHtml.match(/<button[^>]+data-testid="phone-home-kpi-decide"[\s\S]*?<\/button>/) ?? [];
      assert.ok(phoneKpi, `${st.name}: renders phone Home KPI`);
      const [phoneNeeds] = phoneHtml.match(/<section[^>]+data-testid="phone-home-needs"[\s\S]*?<\/section>/) ?? [];
      assert.ok(phoneNeeds, `${st.name}: renders phone Home Needs you section`);
      if (st.expectClear) {
        assert.match(phoneKpi, />0</, `${st.name}: phone KPI shows 0`);
        assert.match(phoneKpi, /to decide/, `${st.name}: phone KPI says to decide`);
        assert.match(phoneNeeds, st.phoneBodyRe, `${st.name}: phone Needs you body shows confirmed zero copy`);
      } else {
        assert.match(phoneKpi, /Count unavailable/, `${st.name}: phone KPI says Count unavailable`);
        assert.doesNotMatch(phoneKpi, /to decide/, `${st.name}: phone KPI drops to decide`);
        assert.match(phoneNeeds, st.phoneBodyRe, `${st.name}: phone Needs you body shows non-clear copy`);
        assert.doesNotMatch(phoneNeeds, /Nothing needs you/, `${st.name}: phone Needs you body never says Nothing needs you`);
      }
    }
  } finally {
    resetProposalStoreForTest();
  }
});

test("bug-4792 r6: HomeMockView hero uses isDecideCountDash so unreadable, incomplete, and loading never say Nothing needs you", () => {
  const now = Date.parse("2027-01-01T12:00:00.000Z");
  const digestWithTry = {
    since: new Date(now - 3_600_000).toISOString(),
    generatedAt: new Date(now).toISOString(),
    studioBudget: null,
    projects: [{
      projectId: "alpha",
      name: "Alpha",
      playable: [{ kind: "playtest", label: "Demo build", href: "https://example.test/demo", noteCount: 0 }],
      changes: [],
      decisions: { openCount: 0, recentCount: 0 },
      status: {
        posture: null,
        asleep: false,
        held: false,
        blockedCount: 0,
        budgetTracked: false,
        budget: "—",
        stoppedAtBudget: null,
      },
    }],
  };
  const baseMock = {
    digest: digestWithTry,
    error: false,
    onRetry() {},
    decideRows: [],
    history: {},
    watch: [],
    showAllTry: false,
    setShowAllTry() {},
    record() {},
    restoredFocus: { current: null },
    views,
    folders: [],
    projectModel: () => ({ conversations: [], projectErr: false, totalNeedsYou: 0, core: { bugs: { pin: null }, overlord: { status: "idle" }, riffbot: { status: "idle" }, deskWorkers: [] }, hubNeedsYou: 0, deskErr: false }),
    renderDirection: () => null,
    now,
    onOpenProject() {},
    onOpenLane() {},
    onOpenAttention() {},
    onOpenAttentionRow() {},
    onOpenMain() {},
    decideCountsByProject: new Map(),
  };

  const cases = [
    {
      name: "unreadable > 0 with count 0",
      props: { badgeCount: 0, badgeUnreadable: 1, badgeIncomplete: false },
      expectUnknown: true,
      titleRe: /Some decisions couldn&#x27;t be checked/,
    },
    {
      name: "incomplete with count 0",
      props: { badgeCount: 0, badgeUnreadable: 0, badgeIncomplete: true },
      expectUnknown: true,
      titleRe: /Some decisions couldn&#x27;t be checked/,
    },
    {
      name: "loading with count null",
      props: { badgeCount: null, badgeUnreadable: 0, badgeIncomplete: false },
      expectUnknown: true,
      titleRe: /Checking what needs you/,
    },
    {
      name: "loading proposals with count 0 (incomplete true)",
      props: { badgeCount: 0, badgeUnreadable: 0, badgeIncomplete: true },
      expectUnknown: true,
      titleRe: /Some decisions couldn&#x27;t be checked/,
    },
    {
      name: "confirmed complete zero (with try row)",
      props: { badgeCount: 0, badgeUnreadable: 0, badgeIncomplete: false },
      expectUnknown: false,
      titleRe: /Try Demo build/,
      metaRe: /Nothing needs a decision/,
    },
    {
      name: "confirmed complete zero (no try row)",
      props: { digest: { since: new Date(now).toISOString(), generatedAt: new Date(now).toISOString(), studioBudget: null, projects: [] }, badgeCount: 0, badgeUnreadable: 0, badgeIncomplete: false },
      expectUnknown: false,
      titleRe: /Nothing needs you right now/,
    },
  ];

  for (const c of cases) {
    const html = renderToStaticMarkup(createElement(HomeMockView, { ...baseMock, ...c.props }));
    const [hero] = html.match(/<section[^>]+data-testid="home-start-here"[\s\S]*?<\/section>/) ?? [];
    const [kpi] = html.match(/<button[^>]+data-testid="home-kpi-decide"[\s\S]*?<\/button>/) ?? [];
    assert.ok(hero, `${c.name}: renders hero`);
    assert.ok(kpi, `${c.name}: renders Decide KPI`);
    assert.match(hero, c.titleRe, `${c.name}: hero title matches`);
    if (c.metaRe) assert.match(hero, c.metaRe, `${c.name}: hero meta matches`);
    if (c.expectUnknown) {
      assert.match(kpi, /data-tone="unknown"/, `${c.name}: KPI has unknown tone`);
      assert.match(kpi, />—</, `${c.name}: KPI shows em-dash`);
      assert.doesNotMatch(hero, /Nothing needs you/, `${c.name}: hero never says Nothing needs you`);
      assert.doesNotMatch(hero, /Nothing needs a decision/, `${c.name}: active Try branch never says Nothing needs a decision`);
    } else {
      assert.match(kpi, /data-tone="pink"/, `${c.name}: KPI has pink tone`);
      assert.match(kpi, />0</, `${c.name}: KPI shows 0`);
    }
  }
});

test("bug-4792 H1: ShellV2NeedsChip, NeedsCaption, and ShellV2RightStack honor incomplete without false all-clear", async () => {
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { transformSync } = await import("rolldown/utils");
  const root = resolve(import.meta.dirname, "..");
  const dir = mkdtempSync(join(tmpdir(), "vs-needs-chip-h1-"));
  try {
    const reactUrl = import.meta.resolve("react");
    writeFileSync(join(dir, "react-client.mjs"), `export * from ${JSON.stringify(reactUrl)};\nexport const useSyncExternalStore = (_s, get) => get();`);
    const chipSrc = readFileSync(join(root, "src", "shellV2NeedsChip.tsx"), "utf8");
    const chipCode = transformSync("shellV2NeedsChip.tsx", chipSrc, { lang: "tsx", jsx: { runtime: "classic" } }).code
      .replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
      .replace(/from "react"/, 'from "./react-client.mjs"')
      .replace(/import "\.\/shellV2NeedsChip\.css";/, "")
      .replace(/from "\.\/decideCounts"/, `from ${JSON.stringify(pathToFileURL(join(root, "src", "decideCounts.ts")).href)}`);
    writeFileSync(join(dir, "shellV2NeedsChip.mjs"), chipCode);
    const { ShellV2NeedsChip, publishNeedsChip } = await import(pathToFileURL(join(dir, "shellV2NeedsChip.mjs")).href);

    // ShellV2NeedsChip error / incomplete zero, partial non-zero, confirmed zero
    publishNeedsChip({ count: 0, hidden: 0, incomplete: true, unreadable: 0 });
    const chipErr = renderToStaticMarkup(createElement(ShellV2NeedsChip));
    assert.match(chipErr, /data-unknown="true"/);
    assert.match(chipErr, />—</);
    assert.doesNotMatch(chipErr, /Nothing needs you/);

    publishNeedsChip({ count: 3, hidden: 0, incomplete: true, unreadable: 0 });
    const chipPartial = renderToStaticMarkup(createElement(ShellV2NeedsChip));
    assert.match(chipPartial, />3\+</);
    assert.match(chipPartial, /At least 3 waiting/);
    assert.doesNotMatch(chipPartial, /Nothing needs you/);

    publishNeedsChip({ count: 0, hidden: 0, incomplete: false, unreadable: 0 });
    const chipZero = renderToStaticMarkup(createElement(ShellV2NeedsChip));
    assert.match(chipZero, /data-empty="true"/);
    assert.match(chipZero, /Nothing needs you in any project/);
    publishNeedsChip(null);

    // NeedsCaption direct sanity (error, partial, confirmed zero)
    const capErr = renderToStaticMarkup(createElement(NeedsCaption, { features: 0, openAsks: 0, incomplete: true, unreadable: 0 }));
    assert.match(capErr, /Features only\. Other open asks are in Decide\./);
    assert.doesNotMatch(capErr, /No other ask is open/);
    const capPartial = renderToStaticMarkup(createElement(NeedsCaption, { features: 0, openAsks: 3, incomplete: true, unreadable: 0 }));
    assert.match(capPartial, /Features only\. 3\+ open asks wait in Decide, none tied to a feature\./);
    const capZero = renderToStaticMarkup(createElement(NeedsCaption, { features: 0, openAsks: 0, incomplete: false, unreadable: 0 }));
    assert.match(capZero, /Features only\. No other ask is open\./);

    // ShellV2RightStack computes publishedUnknown and collapsed using isDecideCountDash(published.total, ...) and passes incomplete/unreadable to needs chip and toggle count
    const stackSrc = readFileSync(new URL("../src/ShellV2RightStack.tsx", import.meta.url), "utf8");
    assert.match(stackSrc, /isDecideCountDash\(published\.total, publishedUnreadable, publishedIncomplete\)/);
    assert.match(stackSrc, /const collapsed = cockpit === true && !publishedUnknown && !publishedIncomplete && publishedUnreadable === 0/);
    assert.match(stackSrc, /publishNeedsChip\(\{ count: decisionCount, hidden: 0, incomplete: publishedIncomplete, unreadable: publishedUnreadable, loading: publishedLoading \}\)/);
    assert.match(stackSrc, /formatDecideCount\(toggleCountSource, publishedUnreadable, publishedIncomplete\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bug-4792 L2: 3 chat asks while proposals are loading renders '3+' (incomplete regardless of total) and Decide heading never shows confirmed 0", async () => {
  const { readFileSync } = await import("node:fs");
  resetProposalStoreForTest();
  // BoringHome with 3 asks and omitted decideIncomplete (proposalStatus SSR snapshot is "loading")
  const homeHtml = renderToStaticMarkup(createElement(BoringHome, {
    owner: "you",
    decisions: [],
    attention: [],
    decideCount: 3,
    decideUnreadable: 0,
    decideCountsByProject: new Map([["alpha", 3]]),
    views,
    folders: [],
    projectModel: () => ({ conversations: [], projectErr: false, totalNeedsYou: 0, core: { bugs: { pin: null }, overlord: { status: "idle" }, riffbot: { status: "idle" }, deskWorkers: [] }, hubNeedsYou: 0, deskErr: false }),
    renderDirection: () => null,
    now: Date.parse("2027-01-01T12:00:00.000Z"),
    onOpenAttentionRow() {},
    onOpenDecide() {},
    onOpenProject() {},
    onOpenLane() {},
    onOpenAttention() {},
    onOpenMain() {},
  }));
  const [decideCard] = homeHtml.match(/<section[^>]+aria-labelledby="home-decide"[\s\S]*?<\/section>/) ?? [];
  assert.ok(decideCard, "renders Home Decide card");
  assert.match(decideCard, />3\+</, `expected 3+ while loading with 3 asks, got: ${decideCard}`);
  assert.doesNotMatch(decideCard, />3</);

  // Confirm ShellV2DirectionQueue, BoringAde, and BoringHome no longer gate loading on total === 0
  const dq = readFileSync(new URL("../src/ShellV2DirectionQueue.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(dq, /proposalStatus === "loading" && decideCounts\.total === 0/);
  const ade = readFileSync(new URL("../src/BoringAde.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(ade, /proposalStatus === "loading" && localDecideCounts\.total === 0/);
  const home = readFileSync(new URL("../src/BoringHome.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(home, /proposalStatus === "loading" && badgeCount === 0/);

  // Confirm One Decide heading includes loading via countIncomplete/decidePartial and never prints confirmed 0
  const desk = readFileSync(new URL("../src/BoringDecisionDesk.tsx", import.meta.url), "utf8");
  assert.match(desk, /const proposalLoading = proposalTeamIds\.length > 0 && proposalStatus === "loading";/);
  assert.match(desk, /const countIncomplete = proposalUnavailable \|\| proposalLoading;/);
  assert.match(desk, /const decidePartial = decideCounts\.unreadableCount > 0 \|\| countIncomplete;/);
  assert.match(desk, /"Checking for proposals…"/);
});

test("bug-4783 H1 & M1: ShellV2PhoneHome per-project and global counts across unknown, fresh partial, confirmed zero, and no-fetcher loading", () => {
  const basePhone = {
    views,
    current: "alpha",
    decisions: [],
    onOpenProject() {},
    onOpenNeeds() {},
    onOpenTryItem() {},
    onOpenTryTab() {},
  };
  const projectSpans = (html) => [...html.matchAll(/<span[^>]*data-testid="phone-home-project-needs"[^>]*>([^<]*)<\/span>/g)].map((m) => ({ tag: m[0], text: m[1] }));
  const kpiBlock = (html) => (html.match(/<button[^>]+data-testid="phone-home-kpi-decide"[\s\S]*?<\/button>/) ?? [])[0] ?? "";
  const needsBlock = (html) => (html.match(/<section[^>]+data-testid="phone-home-needs"[\s\S]*?<\/section>/) ?? [])[0] ?? "";

  try {
    // 1. Unknown (no data, settled without fetcher)
    resetProposalStoreForTest();
    assert.equal(resolveProposalStatus(["alpha", "beta"]), "unknown");
    const unknownHtml = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
      ...basePhone,
      counts: new Map(),
      needsTotal: null,
      needsUnreadable: 0,
      needsIncomplete: true,
      needsLoading: false,
    }));
    assert.match(kpiBlock(unknownHtml), /data-tone="unknown"/);
    assert.match(kpiBlock(unknownHtml), />—</);
    assert.match(kpiBlock(unknownHtml), /Count unavailable/);
    assert.match(needsBlock(unknownHtml), /class="mock-chip" data-unknown="true">—<\/span>/);
    assert.match(needsBlock(unknownHtml), /Count unavailable — some proposals couldn&#x27;t be checked\./);
    assert.doesNotMatch(needsBlock(unknownHtml), /Checking what needs you/);
    assert.doesNotMatch(needsBlock(unknownHtml), /Nothing needs you/);
    for (const span of projectSpans(unknownHtml)) {
      assert.equal(span.text, "Count unavailable");
      assert.match(span.tag, /data-state="unknown"/);
    }

    // 2a. Fresh partial (complete:false + skippedLanes on alpha only; alpha=2, beta=0 confirmed complete)
    resetProposalStoreForTest();
    mergeProposalIncompleteForTeams(["alpha"], { alpha: ["missing-lane"] }, false, []);
    mergeProposalIncompleteForTeams(["beta"], {}, false, []);
    const partialScopedHtml = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
      ...basePhone,
      counts: new Map([["alpha", 2], ["beta", 0]]),
      needsTotal: 2,
      needsUnreadable: 0,
      needsIncomplete: true,
      incompleteProjects: new Set(["alpha"]),
      needsLoading: false,
    }));
    assert.match(kpiBlock(partialScopedHtml), />2\+</);
    assert.doesNotMatch(kpiBlock(partialScopedHtml), />2</);
    assert.match(needsBlock(partialScopedHtml), /class="mock-chip">2\+<\/span>/);
    assert.match(needsBlock(partialScopedHtml), /2\+ items wait for your answer/);
    assert.doesNotMatch(needsBlock(partialScopedHtml), /2 items wait for your answer/);
    assert.doesNotMatch(needsBlock(partialScopedHtml), /Nothing needs you/);
    const scopedSpans = projectSpans(partialScopedHtml);
    assert.equal(scopedSpans.length, 2);
    assert.equal(scopedSpans[0].text, "2+ need you");
    assert.match(scopedSpans[0].tag, /data-state="attn"/);
    assert.equal(scopedSpans[1].text, "0 need you");
    assert.match(scopedSpans[1].tag, /data-state="idle"/);

    // 2b. Fresh partial without scoped incompleteProjects: beta=0 MUST show Count unavailable (no false 0)
    const partialUnscopedHtml = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
      ...basePhone,
      counts: new Map([["alpha", 2], ["beta", 0]]),
      needsTotal: 2,
      needsUnreadable: 0,
      needsIncomplete: true,
      needsLoading: false,
    }));
    assert.match(kpiBlock(partialUnscopedHtml), />2\+</);
    assert.match(needsBlock(partialUnscopedHtml), /2\+ items wait for your answer/);
    const unscopedSpans = projectSpans(partialUnscopedHtml);
    assert.equal(unscopedSpans[0].text, "2+ need you");
    assert.equal(unscopedSpans[1].text, "Count unavailable");
    assert.match(unscopedSpans[1].tag, /data-state="unknown"/);

    // 2c. Fresh partial with total=0 (complete:false + skippedLanes, 0 known items): dash everywhere, never "0" or "Nothing needs you"
    const partialZeroHtml = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
      ...basePhone,
      counts: new Map([["alpha", 0], ["beta", 0]]),
      needsTotal: 0,
      needsUnreadable: 0,
      needsIncomplete: true,
      incompleteProjects: new Set(["alpha", "beta"]),
      needsLoading: false,
    }));
    assert.match(kpiBlock(partialZeroHtml), /data-tone="unknown"/);
    assert.match(kpiBlock(partialZeroHtml), />—</);
    assert.match(needsBlock(partialZeroHtml), /class="mock-chip" data-unknown="true">—<\/span>/);
    assert.match(needsBlock(partialZeroHtml), /Count unavailable — some proposals couldn&#x27;t be checked\./);
    assert.doesNotMatch(needsBlock(partialZeroHtml), /Nothing needs you/);
    for (const span of projectSpans(partialZeroHtml)) {
      assert.equal(span.text, "Count unavailable");
      assert.match(span.tag, /data-state="unknown"/);
    }

    // 3. Confirmed zero (complete empty -> 0 and "Nothing needs you")
    resetProposalStoreForTest();
    mergeProposalIncompleteForTeams(["alpha", "beta"], {}, false, []);
    assert.equal(resolveProposalStatus(["alpha", "beta"]), "ready");
    const zeroHtml = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
      ...basePhone,
      counts: new Map([["alpha", 0], ["beta", 0]]),
      needsTotal: 0,
      needsUnreadable: 0,
      needsIncomplete: false,
      needsLoading: false,
    }));
    assert.match(kpiBlock(zeroHtml), /data-tone="pink"/);
    assert.match(kpiBlock(zeroHtml), />0</);
    assert.match(kpiBlock(zeroHtml), /to decide/);
    assert.doesNotMatch(needsBlock(zeroHtml), /class="mock-chip"/);
    assert.match(needsBlock(zeroHtml), /Nothing needs you right now\./);
    for (const span of projectSpans(zeroHtml)) {
      assert.equal(span.text, "0 need you");
      assert.match(span.tag, /data-state="idle"/);
    }

    // 4. No-fetcher loading settles to unknown (never stuck "loading", never false 0); active fetcher keeps "loading"
    resetProposalStoreForTest();
    assert.equal(resolveProposalStatus(["alpha", "beta"]), "unknown");
    const unreg = registerProposalFetcher(["alpha", "beta"]);
    assert.equal(resolveProposalStatus(["alpha", "beta"]), "loading");
    const loadingHtml = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
      ...basePhone,
      counts: new Map(),
      needsTotal: null,
      needsUnreadable: 0,
      needsIncomplete: true,
      needsLoading: true,
    }));
    assert.match(kpiBlock(loadingHtml), />—</);
    assert.match(needsBlock(loadingHtml), /Checking what needs you…/);
    unreg();
    assert.equal(resolveProposalStatus(["alpha", "beta"]), "unknown");
    const settledHtml = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
      ...basePhone,
      counts: new Map(),
      needsTotal: 0,
      needsUnreadable: 0,
      needsIncomplete: resolveProposalStatus(["alpha", "beta"]) !== "ready",
      needsLoading: resolveProposalStatus(["alpha", "beta"]) === "loading",
    }));
    assert.match(kpiBlock(settledHtml), /data-tone="unknown"/);
    assert.match(kpiBlock(settledHtml), />—</);
    assert.match(needsBlock(settledHtml), /Count unavailable — some proposals couldn&#x27;t be checked\./);
    assert.doesNotMatch(needsBlock(settledHtml), /Checking what needs you/);
    assert.doesNotMatch(needsBlock(settledHtml), /Nothing needs you/);
    for (const span of projectSpans(settledHtml)) {
      assert.equal(span.text, "Count unavailable");
      assert.match(span.tag, /data-state="unknown"/);
    }
  } finally {
    resetProposalStoreForTest();
  }
});

test("idea-4904: ShellV2PhoneHome scopes unreadable needs by project while retaining conservative unknown and global partial totals", () => {
  const basePhone = {
    views,
    current: "alpha",
    decisions: [],
    needsLoading: false,
    onOpenProject() {},
    onOpenNeeds() {},
    onOpenTryItem() {},
    onOpenTryTab() {},
  };
  const projectSpans = (html) => [...html.matchAll(/<span[^>]*data-testid="phone-home-project-needs"[^>]*>([^<]*)<\/span>/g)].map((m) => ({ tag: m[0], text: m[1] }));
  const kpiBlock = (html) => (html.match(/<button[^>]+data-testid="phone-home-kpi-decide"[\s\S]*?<\/button>/) ?? [])[0] ?? "";
  const needsBlock = (html) => (html.match(/<section[^>]+data-testid="phone-home-needs"[\s\S]*?<\/section>/) ?? [])[0] ?? "";

  // 1. Alpha unreadable (count 2), Beta healthy zero (count 0): Beta keeps "0 need you", global stays "2+"
  const scopedAlphaTwo = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
    ...basePhone,
    counts: new Map([["alpha", 2], ["beta", 0]]),
    needsTotal: 2,
    needsUnreadable: 1,
    unreadableProjects: new Set(["alpha"]),
    needsIncomplete: false,
  }));
  assert.match(kpiBlock(scopedAlphaTwo), />2\+</);
  assert.doesNotMatch(kpiBlock(scopedAlphaTwo), />2</);
  assert.match(needsBlock(scopedAlphaTwo), /class="mock-chip">2\+<\/span>/);
  assert.match(needsBlock(scopedAlphaTwo), /2\+ items wait for your answer/);
  assert.doesNotMatch(needsBlock(scopedAlphaTwo), /Nothing needs you/);
  const spans1 = projectSpans(scopedAlphaTwo);
  assert.equal(spans1.length, 2);
  assert.equal(spans1[0].text, "2+ need you");
  assert.match(spans1[0].tag, /data-state="attn"/);
  assert.equal(spans1[1].text, "0 need you");
  assert.match(spans1[1].tag, /data-state="idle"/);

  // 2. Alpha unreadable (count 0), Beta healthy zero (count 0): Alpha "Count unavailable", Beta "0 need you", global dash
  const scopedAlphaZero = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
    ...basePhone,
    counts: new Map([["alpha", 0], ["beta", 0]]),
    needsTotal: 0,
    needsUnreadable: 1,
    unreadableProjects: new Set(["alpha"]),
    needsIncomplete: false,
  }));
  assert.match(kpiBlock(scopedAlphaZero), /data-tone="unknown"/);
  assert.match(kpiBlock(scopedAlphaZero), />—</);
  assert.match(needsBlock(scopedAlphaZero), /class="mock-chip" data-unknown="true">—<\/span>/);
  assert.doesNotMatch(needsBlock(scopedAlphaZero), /Nothing needs you/);
  const spans2 = projectSpans(scopedAlphaZero);
  assert.equal(spans2[0].text, "Count unavailable");
  assert.match(spans2[0].tag, /data-state="unknown"/);
  assert.match(spans2[0].tag, /aria-label="Can&#x27;t check what needs you in Alpha"/);
  assert.equal(spans2[1].text, "0 need you");
  assert.match(spans2[1].tag, /data-state="idle"/);

  // 3. Alpha unreadable (count 0), Beta healthy 3: Alpha "Count unavailable", Beta "3 need you", global "3+"
  const scopedBetaThree = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
    ...basePhone,
    counts: new Map([["alpha", 0], ["beta", 3]]),
    needsTotal: 3,
    needsUnreadable: 1,
    unreadableProjects: new Set(["alpha"]),
    needsIncomplete: false,
  }));
  assert.match(kpiBlock(scopedBetaThree), />3\+</);
  const spans3 = projectSpans(scopedBetaThree);
  assert.equal(spans3[0].text, "Count unavailable");
  assert.match(spans3[0].tag, /data-state="unknown"/);
  assert.equal(spans3[1].text, "3 need you");
  assert.match(spans3[1].tag, /data-state="attn"/);

  // 4. Case-insensitive matching on unreadableProjects
  const scopedMixedCase = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
    ...basePhone,
    counts: new Map([["alpha", 0], ["beta", 0]]),
    needsTotal: 0,
    needsUnreadable: 1,
    unreadableProjects: new Set(["Alpha"]),
    needsIncomplete: false,
  }));
  const spans4 = projectSpans(scopedMixedCase);
  assert.equal(spans4[0].text, "Count unavailable");
  assert.match(spans4[0].tag, /data-state="unknown"/);
  assert.equal(spans4[1].text, "0 need you");
  assert.match(spans4[1].tag, /data-state="idle"/);

  // 5. Missing/empty/blank unreadableProjects attribution retains conservative unknown for Beta
  for (const [label, unreadableProjects] of [
    ["undefined", undefined],
    ["empty set", new Set()],
    ["blank-only set", new Set(["   "])],
  ]) {
    const html = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
      ...basePhone,
      counts: new Map([["alpha", 2], ["beta", 0]]),
      needsTotal: 2,
      needsUnreadable: 1,
      unreadableProjects,
      needsIncomplete: false,
    }));
    assert.match(kpiBlock(html), />2\+</, `${label}: global stays 2+`);
    const spans = projectSpans(html);
    assert.equal(spans[0].text, "2+ need you", `${label}: alpha stays 2+`);
    assert.equal(spans[1].text, "Count unavailable", `${label}: beta must stay Count unavailable`);
    assert.match(spans[1].tag, /data-state="unknown"/, `${label}: beta state unknown`);
  }

  // 6. Proposal incompleteProjects alone must NOT clear global needsUnreadable for Beta
  const incompleteOnly = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
    ...basePhone,
    counts: new Map([["alpha", 2], ["beta", 0]]),
    needsTotal: 2,
    needsUnreadable: 1,
    needsIncomplete: true,
    incompleteProjects: new Set(["alpha"]),
  }));
  const spans6 = projectSpans(incompleteOnly);
  assert.equal(spans6[0].text, "2+ need you");
  assert.equal(spans6[1].text, "Count unavailable", "incompleteProjects must not clear unattributed unreadable chats");
  assert.match(spans6[1].tag, /data-state="unknown"/);

  // 7. Combined independent sources: Alpha unreadable (1), Beta incomplete proposals (0)
  const combined = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
    ...basePhone,
    counts: new Map([["alpha", 1], ["beta", 0]]),
    needsTotal: 1,
    needsUnreadable: 1,
    unreadableProjects: new Set(["alpha"]),
    needsIncomplete: true,
    incompleteProjects: new Set(["beta"]),
  }));
  assert.match(kpiBlock(combined), />1\+</);
  const spans7 = projectSpans(combined);
  assert.equal(spans7[0].text, "1+ need you");
  assert.match(spans7[0].tag, /data-state="attn"/);
  assert.equal(spans7[1].text, "Count unavailable");
  assert.match(spans7[1].tag, /data-state="unknown"/);

  // 8. Global needsTotal=null still marks both projects Count unavailable even with scoped unreadableProjects
  const totalNull = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
    ...basePhone,
    counts: new Map([["alpha", 0], ["beta", 0]]),
    needsTotal: null,
    needsUnreadable: 1,
    unreadableProjects: new Set(["alpha"]),
    needsIncomplete: false,
  }));
  for (const span of projectSpans(totalNull)) {
    assert.equal(span.text, "Count unavailable");
    assert.match(span.tag, /data-state="unknown"/);
  }

  // 9. Unreadable project outside visible views (e.g. asleep/removed): visible healthy zeros stay visible, global stays dash
  const outside = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
    ...basePhone,
    counts: new Map([["alpha", 0], ["beta", 0]]),
    needsTotal: 0,
    needsUnreadable: 1,
    unreadableProjects: new Set(["gamma"]),
    needsIncomplete: false,
  }));
  assert.match(kpiBlock(outside), /data-tone="unknown"/);
  assert.match(kpiBlock(outside), />—</);
  for (const span of projectSpans(outside)) {
    assert.equal(span.text, "0 need you");
    assert.match(span.tag, /data-state="idle"/);
  }

  // 10. Bottom tab remains globally partial when any project is unreadable
  const tabsPartial = renderToStaticMarkup(createElement(ShellV2PhoneTabs, {
    active: "Home",
    onPick() {},
    needsCount: 2,
    needsUnreadable: 1,
  }));
  assert.match(tabsPartial, /aria-label="Needs you, 2\+ open, 1 chat unreadable"/);
  assert.match(tabsPartial, />2\+</);

  // 11. unreadableByProject map: multiple unreadables, partial attribution fails closed, blank/empty fail closed, outside views keep healthy zeros
  const mapAlphaTwo = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
    ...basePhone,
    counts: new Map([["alpha", 1], ["beta", 0]]),
    needsTotal: 1,
    needsUnreadable: 2,
    unreadableByProject: new Map([["alpha", 2]]),
    needsIncomplete: false,
  }));
  const spans11a = projectSpans(mapAlphaTwo);
  assert.equal(spans11a[0].text, "1+ need you");
  assert.equal(spans11a[1].text, "0 need you");

  for (const [label, unreadableByProject] of [
    ["empty map", new Map()],
    ["blank-only key", new Map([["   ", 2]])],
    ["partial sum (1 of 2 attributed)", new Map([["alpha", 1]])],
  ]) {
    const html = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
      ...basePhone,
      counts: new Map([["alpha", 1], ["beta", 0]]),
      needsTotal: 1,
      needsUnreadable: 2,
      unreadableByProject,
      needsIncomplete: false,
    }));
    const spans = projectSpans(html);
    assert.equal(spans[0].text, "1+ need you", `${label}: alpha stays 1+`);
    assert.equal(spans[1].text, "Count unavailable", `${label}: beta fails closed`);
    assert.match(spans[1].tag, /data-state="unknown"/, `${label}: beta state unknown`);
  }

  const mapBothShared = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
    ...basePhone,
    counts: new Map([["alpha", 0], ["beta", 0]]),
    needsTotal: 0,
    needsUnreadable: 1,
    unreadableByProject: new Map([["Alpha", 1], ["Beta", 1]]),
    needsIncomplete: false,
  }));
  for (const span of projectSpans(mapBothShared)) {
    assert.equal(span.text, "Count unavailable");
    assert.match(span.tag, /data-state="unknown"/);
  }
});
