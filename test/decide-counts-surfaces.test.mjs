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
