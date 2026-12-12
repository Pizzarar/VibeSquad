import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../src/UsageDashboard.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const store = readFileSync(new URL("../src/phoneUsageStore.ts", import.meta.url), "utf8");

// Pull the helpers out of usageHelpers.ts without a TS toolchain: strip types from the tab block.
const h = readFileSync(new URL("../src/usageHelpers.ts", import.meta.url), "utf8");
const block = h.slice(h.indexOf("// usa-82: usage dashboard tabs"));
const js = block
  .replace(/export type [^\n]+\n/g, "")
  .replace(/\bexport const USAGE_TABS = \[/, "export const USAGE_TABS = [")
  .replace(/\] as const;/, "];")
  .replace(/: UsageTab \| null/g, "").replace(/: UsageTab/g, "").replace(/: string \| null \| undefined/g, "").replace(/: string \| null/g, "")
  .replace(/\(loc: \{[^}]*\}, tab\)/, "(loc, tab)").replace(/\(search: string, stored\)/, "(search, stored)").replace(/\(v\)/, "(v)")
  .replace(/\(cur, key: string\)/, "(cur, key)").replace(/\): UsageTab \| null \{/g, ") {").replace(/\): UsageTab \{/g, ") {").replace(/\): string \{/g, ") {")
  .replace(/\(v: string \| null \| undefined\)/, "(v)");
const H = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));

// Section testids and the single tab each must render under (plan docs/PLAN_USAGE_TABS_AND_PROVIDERS.md table).
const MAP = {
  overview: ["usage-review", "usage-limits"],
  providers: ["usage-providers-placeholder"],
  routing: ["usage-ready-time", "usage-loops-collapse"],
  quality: ["usage-quality-panel", "usage-plans"],
  cost: ["usage-efficiency-collapse", "usage-workflows-collapse", "usage-profile-collapse", "usage-roles-collapse"],
  lanes: ["usage-lane-collapse", "usage-plan-rows-panel", "usage-lane-role-panel", "usage-autonomy-collapse"],
};
// Old section testids from before usa-82 (the 8 collapses) plus their inner bodies: each must still exist in the source.
const OLD = ["usage-autonomy-collapse", "usage-plans", "usage-ready-time", "usage-roles-collapse", "usage-lane-collapse", "usage-profile-collapse", "usage-efficiency-collapse", "usage-workflows-collapse"];

const sectionVar = {
  "usage-limits": "secLimits", "usage-ready-time": "secReady", "usage-loops-collapse": "secLoops", "usage-quality-panel": "secQuality", "usage-plans": "secPlans",
  "usage-efficiency-collapse": "secEfficiency", "usage-workflows-collapse": "secWorkflows", "usage-profile-collapse": "secProfiles", "usage-roles-collapse": "secRoles",
  "usage-lane-collapse": "secLanes", "usage-plan-rows-panel": "secPlanRows", "usage-lane-role-panel": "secLaneRole", "usage-autonomy-collapse": "secAutonomy",
};
const panelFor = (tab) => {
  const i = src.indexOf(`{tab === "${tab}" && `);
  assert.ok(i >= 0, `no panel for ${tab}`);
  const j = src.indexOf("\n", i);
  const end = tab === "overview" ? src.indexOf(`{tab === "providers"`) : j;
  return src.slice(i, end);
};

test("usa-82: every section is rendered by exactly one tab panel", () => {
  const seen = new Map();
  for (const [tab, ids] of Object.entries(MAP)) {
    const body = panelFor(tab);
    for (const id of ids) {
      const v = sectionVar[id];
      if (v) assert.ok(body.includes(`{${v}}`), `${id} (${v}) missing in ${tab}`);
      assert.ok(!seen.has(id), `${id} is in two tabs`);
      seen.set(id, tab);
    }
  }
  // every secX variable is used by exactly one panel
  for (const v of new Set(Object.values(sectionVar))) {
    const uses = Object.keys(MAP).filter((t) => panelFor(t).includes(`{${v}}`));
    assert.equal(uses.length, 1, `${v} used in tabs: ${uses.join(",")}`);
  }
  // old testids still exist in source
  for (const id of OLD) assert.ok(src.includes(`"${id}"`) || src.includes(`testid="${id}"`), `lost ${id}`);
  // usage-review is the TriageCrt section, mounted in Overview
  assert.ok(panelFor("overview").includes("<TriageCrt"));
});

test("usa-82: tab bar uses tablist/tab/tabpanel aria and roving tabindex", () => {
  assert.match(src, /role="tablist"/);
  assert.match(src, /role="tab"/);
  assert.match(src, /role="tabpanel"/);
  assert.match(src, /aria-selected=\{tab === t\.key\}/);
  assert.match(src, /aria-controls=/);
  assert.match(src, /tabIndex=\{tab === t\.key \? 0 : -1\}/);
  assert.match(src, /onKeyDown=\{onTabKey\}/);
  assert.deepEqual(H.USAGE_TABS.map((t) => t.key), ["overview", "providers", "routing", "quality", "cost", "lanes"]);
});

test("usa-82: ?tab= round-trips and keeps other params", () => {
  for (const t of H.USAGE_TABS) {
    const url = H.usageTabUrl({ pathname: "/", search: "?usage=1&provider=codex", hash: "#x" }, t.key);
    const q = new URL(url, "http://x").search;
    assert.equal(new URLSearchParams(q).get("usage"), "1");
    assert.equal(new URLSearchParams(q).get("provider"), "codex");
    assert.ok(url.endsWith("#x"));
    assert.equal(H.resolveUsageTab(q, null), t.key);
  }
  assert.equal(H.usageTabUrl({ pathname: "/", search: "?tab=cost", hash: "" }, "overview"), "/");
  assert.equal(H.resolveUsageTab("?tab=bogus", "cost"), "cost");
  assert.equal(H.resolveUsageTab("?tab=lanes", "cost"), "lanes", "URL beats localStorage");
  assert.equal(H.resolveUsageTab("", null), "overview");
});

test("usa-82: arrow keys cycle, Home/End jump", () => {
  assert.equal(H.nextUsageTab("overview", "ArrowRight"), "providers");
  assert.equal(H.nextUsageTab("lanes", "ArrowRight"), "overview");
  assert.equal(H.nextUsageTab("overview", "ArrowLeft"), "lanes");
  assert.equal(H.nextUsageTab("cost", "Home"), "overview");
  assert.equal(H.nextUsageTab("cost", "End"), "lanes");
  assert.equal(H.nextUsageTab("cost", "x"), null);
});

test("usa-82: Back/Forward wired via pushState + popstate; phone store keeps tab entries from breaking close", () => {
  assert.match(src, /history\.pushState\(/);
  assert.match(src, /addEventListener\("popstate"/);
  assert.match(src, /localStorage\.setItem\(USAGE_TAB_KEY/);
  assert.match(store, /!history\.state\?\.usageTab/);
});

test("usa-82: tab bar scrolls sideways, page does not", () => {
  const rule = css.match(/^\.usage-tabs \{ display: flex[^}]*\}/m)[0];
  assert.match(rule, /overflow-x: auto/);
  assert.match(rule, /flex-wrap: nowrap/);
  assert.match(rule, /max-width: 100%/);
  assert.match(css, /\.usage-tab \{[^}]*flex: none/);
  assert.match(css, /\.phone-usage-body \{[^}]*overflow-x: hidden/);
});
