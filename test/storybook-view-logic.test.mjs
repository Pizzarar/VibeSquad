import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "rolldown/utils";

// MermaidView.tsx: load only the pure parser half (same trick as mermaid-view.test.mjs).
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".tsx")) {
      const raw = readFileSync(fileURLToPath(url), "utf8");
      const cut = raw.indexOf("// ─── React Component");
      return { format: "module-typescript", shortCircuit: true, source: cut !== -1 ? raw.slice(0, cut) : raw };
    }
    return nextLoad(url, context);
  },
});
const { parseMermaid } = await import("../src/MermaidView.tsx");
const L = await import("../src/storybookLogic.ts");

const snap = JSON.parse(readFileSync(new URL("./fixtures/storybook/efi-mini.json", import.meta.url), "utf8"));
const idx = L.indexEntities(snap.entities);

describe("storybookLogic", () => {
  test("finding→category map", () => {
    for (const c of ["#1", "#2", "#5"]) assert.equal(L.findingCategory(c), "broken");
    for (const c of ["#3", "#4", "#6", "#7", "#9", "#10", "#11"]) assert.equal(L.findingCategory(c), "inconsistent");
    assert.equal(L.findingCategory("#8"), "missing");
    assert.equal(L.findingCategory("#99"), null);
  });

  test("identity is (kind,id): doc trader and doc squad both resolve", () => {
    assert.equal(idx.get("trader", "doc").display, "Doc");
    assert.equal(idx.get("squad", "doc").display, "Saint");
  });

  test("list items: sample finding is Broken, non-OK text lines Unreviewed (matches progress bars)", () => {
    const items = L.buildListItems(snap);
    const broken = items.filter((i) => i.category === "broken");
    assert.equal(broken.length, 1);
    assert.deepEqual(broken[0].entityRef, { kind: "quest_step", id: "popper_2" });
    const unrev = items.filter((i) => i.category === "unreviewed");
    const lines = snap.entities.filter((e) => e.kind === "line");
    assert.equal(unrev.length, lines.filter((e) => L.isUnreviewedLine(e)).length);
    assert.ok(unrev.length > 0);
    assert.ok(!unrev.some((i) => /^OWNER-OK/.test(i.msg)));
  });

  test("OWNER-OK / final rows are not unreviewed; non-OK and non-csv lines are", () => {
    const mk = (status, production = null) => ({ kind: "line", id: "x", display: "t", production, data: { status, text: "t" }, links: [], source: { path: "a", line: 1 } });
    assert.equal(L.isUnreviewedLine(mk("OWNER-OK")), false);
    assert.equal(L.isUnreviewedLine(mk("owner-ok ")), false);
    assert.equal(L.isUnreviewedLine(mk("DRAFT")), true);
    assert.equal(L.isUnreviewedLine({ ...mk(undefined), data: { text: "t" } }), true);
    assert.equal(L.isUnreviewedLine({ ...mk(undefined, "final"), data: { text: "t" } }), false);
    assert.equal(L.isUnreviewedLine(mk("DRAFT"), "ok"), false);
    assert.equal(L.isUnreviewedLine(mk("DRAFT"), "edit"), false);
    assert.equal(L.isUnreviewedLine(mk("DRAFT"), "redo"), true);
    assert.equal(L.isUnreviewedLine(mk("OWNER-OK"), "redo"), true);
  });

  test("filter: empty = all, toggle adds/removes, counts", () => {
    const items = L.buildListItems(snap);
    assert.equal(L.filterItems(items, new Set()).length, items.length);
    const only = L.filterItems(items, L.toggleCategory(new Set(), "broken"));
    assert.ok(only.length >= 1 && only.every((i) => i.category === "broken"));
    assert.equal(L.toggleCategory(new Set(["broken"]), "broken").size, 0);
    const c = L.countByCategory(items);
    assert.equal(c.broken + c.missing + c.inconsistent + c.unreviewed, items.length);
  });

  test("quest chains: per trader, ordered; mermaid links step→target and parses", () => {
    const chains = L.questChains(idx);
    const popper = chains.find((c) => c.traderId === "popper");
    assert.deepEqual(popper.steps.map((s) => s.id), ["popper_1", "popper_2"]);
    const g = L.chainToMermaid(popper, idx);
    assert.match(g.code, /^flowchart (LR|TD)/);
    assert.match(g.code, /n0 --> n2|n0 --> n1/);
    const names = Object.values(g.nodes).map((e) => `${e.kind}:${e.id}`);
    for (const n of ["quest_step:popper_1", "quest_step:popper_2", "item:scrap_metal", "enemy:scav", "location:harbor_district"]) assert.ok(names.includes(n), n);
    const parsed = parseMermaid(g.code);
    assert.equal(parsed.ok, true);
    assert.ok(!g.code.includes("STORY-TODO"));
  });

  test("mermaid: index/rel sanitized, long chains lay out top-down", () => {
    const evil = { ...idx.get("quest_step", "popper_2"), data: { ...idx.get("quest_step", "popper_2").data, index: '1"]; n88["X' } };
    const chain = { traderId: "popper", trader: null, steps: [evil] };
    const g = L.chainToMermaid(chain, idx);
    assert.doesNotMatch(g.code, /n88\[/);
    assert.equal(g.code.split("\n").filter((l) => /^  n\d+\[/.test(l)).length, 1);
    assert.equal(L.mermaidLabel("a%%b"), "a b");
    const many = Array.from({ length: L.LONG_CHAIN + 1 }, (_, i) => ({ ...evil, id: "s" + i, data: { index: i + 1 }, links: [] }));
    assert.match(L.chainToMermaid({ traderId: "p", trader: null, steps: many }, idx).code, /^flowchart TD/);
  });

  test("mermaid labels are sanitized", () => {
    assert.equal(L.mermaidLabel('a "b" [c] {d} (e) | f'), "a b c d e f");
  });

  test("location view: enemy windows, boss, quests", () => {
    const v = L.locationView(idx.get("location", "harbor_district"), idx);
    assert.deepEqual(v.enemies.map((e) => e.id), ["scav", "armored_scav", "boss_dockmaster"]);
    assert.equal(v.enemies[1].minS, 600);
    assert.equal(v.enemies[2].boss, true);
    assert.deepEqual(v.quests.map((q) => q.id), ["popper_2"]);
    assert.ok(v.lore.some((l) => l.id === "map:harbor_district"));
    assert.equal(L.fmtWindow(600, 1800), "10m–30m");
    assert.equal(L.fmtWindow(null, null), "any time");
  });

  test("character view groups csv display-name speakers with id speakers; voice card attached", () => {
    const chars = L.characterViews(idx);
    const popper = chars.find((c) => c.id === "trader:popper");
    assert.ok(popper.card);
    assert.equal(popper.speaker, "Popper");
    assert.ok(popper.lines.length >= 3);
    assert.ok(chars.some((c) => c.id === "narrator:narrator"));
  });

  test("V1 characterViews: trader:doc vs squad:doc split, voice cards folded, speakerless kept under system:system", () => {
    const chars = L.characterViews(idx);
    const doc = chars.find((c) => c.id === "trader:doc");
    const saint = chars.find((c) => c.id === "squad:doc");
    assert.equal(doc.speaker, "Doc");
    assert.equal(saint.speaker, "Saint");
    assert.equal(doc.card.id, "doc");
    assert.equal(saint.card.id, "squad-saint");
    assert.ok(saint.lines.every((l) => l.data.speakerKind === "squad") && doc.lines.every((l) => l.data.speakerKind === "trader"));
    assert.equal(chars.filter((c) => c.card?.id === "squad-saint").length, 1, "no duplicate squad-saint chip");
    assert.ok(!chars.some((c) => c.id.includes("squad-")));
    const sys = chars.find((c) => c.id === "system:system");
    assert.equal(sys.speaker, "System");
    const armory = chars.find((c) => c.id === "system:armory");
    assert.ok(armory.lines.length >= 1 && armory.inferred >= 1);
    assert.equal(armory.speaker, "Armory");
    const bare = { id: "x", kind: "line", display: "x", aliases: [], source: null, links: [], production: null, data: { text: "t" } };
    assert.equal(L.lineSpeakerKey(bare), "system:system");
    assert.equal(L.lineSpeakerKey({ ...bare, data: { speaker: "Popper" } }), "legacy:popper");
  });

  test("V1 speakerKeyOf across line / trader / squad / voice_card", () => {
    const line = snap.entities.find((e) => e.kind === "line" && e.data.speakerKind === "squad");
    assert.equal(L.speakerKeyOf(line), `squad:${line.data.speakerId}`);
    assert.equal(L.speakerKeyOf(idx.get("trader", "doc")), "trader:doc");
    assert.equal(L.speakerKeyOf(idx.get("squad", "doc")), "squad:doc");
    assert.equal(L.speakerKeyOf(idx.get("voice_card", "squad-saint")), "squad:doc");
    assert.equal(L.speakerKeyOf(idx.get("voice_card", "doc")), "trader:doc");
    assert.equal(L.speakerKeyOf(idx.get("location", "harbor_district")), null);
  });

  test("V1 entityCard names Saint / Doc / System screen by (kind,id)", () => {
    const ln = (kind, id) => snap.entities.find((e) => e.kind === "line" && e.data.speakerKind === kind && e.data.speakerId === id);
    assert.equal(L.entityCard(ln("squad", "doc"), idx).speaker, "Saint");
    assert.equal(L.entityCard(ln("trader", "doc"), idx).speaker, "Doc");
    assert.equal(L.entityCard(ln("system", "armory"), idx).speaker, "Armory");
  });

  test("entity card: text, speaker, area, status, owner_note, source file:line", () => {
    const csv = snap.entities.find((e) => e.id.startsWith("csv:data/questlines.json:12"));
    const c = L.entityCard(csv, idx);
    assert.equal(c.status, "DRAFT");
    assert.equal(c.ownerNote, "keep it short");
    assert.equal(c.source, "data/questlines.json:12");
    assert.equal(c.speaker, "Popper");
    assert.match(c.text, /thirty casings/);
    const q = L.entityCard(idx.get("quest_step", "popper_2"), idx);
    assert.equal(q.area, "Harbor District");
    assert.match(q.text, /Kill scav ×10/);
  });

  test("load/refresh interpretation: 404 → none, fetched=false → rate-limit notice", () => {
    assert.equal(L.interpretLoad(404, { error: "x" }).kind, "none");
    assert.equal(L.interpretLoad(200, snap).kind, "ok");
    assert.equal(L.interpretLoad(500, { error: "boom" }).message, "boom");
    const r = L.interpretRefresh(200, { fetched: false, skipped: "rate-limited", nextFetchAt: new Date(Date.now() + 3600e3).toISOString(), ...snap });
    assert.match(r.notice, /one fetch per hour; showing the pinned sha\. Next fetch allowed after/);
    assert.match(r.status, /^Checked .* next fetch /);
    assert.ok(r.snap);
    assert.equal(L.interpretRefresh(200, { fetched: true, nextFetchAt: null, ...snap }).notice, null);
    assert.match(L.interpretRefresh(200, { fetched: true, ...snap }).status, /^Up to date · checked /);
    assert.equal(L.interpretLoad(200, { entities: [] }).kind, "error"); // no sha: malformed payload
    assert.equal(L.interpretRefresh(404, {}).error, L.NO_STORYBOOK);
  });
});

// The known-missing probe (StorybookView.tsx) must notify subscribers when a probe resolves, so a consumer that read the
// cache at render (the phone drawer's "Open Storybook" entry) re-renders once the HEAD request lands — otherwise a slow
// host link leaves the entry visible for a project with no Storybook (UX R21 m1).
test("StorybookView probe notify path: subscribe/notify re-renders consumers when a probe resolves", () => {
  const s = readFileSync(new URL("../src/StorybookView.tsx", import.meta.url), "utf8");
  assert.ok(s.includes("const probeSubs = new Set<() => void>();"), "probe subscriber set");
  assert.ok(s.includes("const probeEmit = () => probeSubs.forEach((f) => f());"), "probe notify");
  assert.match(s, /probe\.set\(projectId, r\.status === 204 \|\| r\.status === 404 \? "missing" : "present"\);\s+probeEmit\(\);/);
  assert.match(s, /probe\.delete\(projectId\);\s+probeEmit\(\);/);
  assert.ok(s.includes("export function useStorybookMissing"), "missing consumer hook");
  assert.ok(s.includes("export function useStorybookPresent"), "present consumer hook");
  assert.ok(s.includes('probe.get(projectId) === "missing"'), "missing hook reads missing status");
  assert.ok(s.includes('probe.get(projectId) === "present"'), "present hook reads present status");
  assert.ok(s.includes("probeSubs.add(cb)") && s.includes("probeSubs.delete(cb)"), "hooks subscribe via useSyncExternalStore");
  assert.ok(s.includes("useSyncExternalStore("), "uses useSyncExternalStore");
});

// ── idea-947: behavioural tests for Storybook probe re-probe on focus/visibilitychange after error ──
describe("Storybook probe re-probe on focus / visibilitychange (idea-947)", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-sb-probe-"));
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origFetch = globalThis.fetch;
  const origDateNow = Date.now;

  const winListeners = new Map();
  const docListeners = new Map();
  const addL = (map) => (ev, fn) => {
    if (!map.has(ev)) map.set(ev, new Set());
    map.get(ev).add(fn);
  };
  const remL = (map) => (ev, fn) => { map.get(ev)?.delete(fn); };
  const fire = (map, ev) => { for (const fn of [...(map.get(ev) ?? [])]) fn(); };

  let fakeNow = 10_000;
  let visibilityState = "visible";
  let fetchHandler = async () => ({ ok: false, status: 500 });
  const fetchCalls = [];

  globalThis.window = {
    addEventListener: addL(winListeners),
    removeEventListener: remL(winListeners),
  };
  globalThis.document = {
    get visibilityState() { return visibilityState; },
    addEventListener: addL(docListeners),
    removeEventListener: remL(docListeners),
  };
  globalThis.fetch = (url, init) => {
    fetchCalls.push({ url, init });
    return fetchHandler(url, init);
  };
  Date.now = () => fakeNow;

  after(() => {
    globalThis.window = origWindow;
    globalThis.document = origDocument;
    globalThis.fetch = origFetch;
    Date.now = origDateNow;
    rmSync(dir, { recursive: true, force: true });
  });

  // Minimal React hook runtime: supports mount, re-render, subscriber notifications, and unmount cleanup.
  const runtime = { active: null };
  globalThis.__sbProbeReact = {
    useSyncExternalStore(sub, getSnap) {
      const inst = runtime.active;
      if (!inst.unsub) inst.unsub = sub(() => { inst.notifies++; });
      return getSnap();
    },
    useEffect(fn, deps) {
      const inst = runtime.active;
      const same = inst.deps && deps && inst.deps.length === deps.length && inst.deps.every((d, i) => Object.is(d, deps[i]));
      if (same) return;
      if (typeof inst.cleanup === "function") inst.cleanup();
      inst.deps = deps;
      inst.cleanup = fn();
    },
  };

  writeFileSync(
    join(dir, "react.mjs"),
    `export default { createElement() { return null; } };
export const useSyncExternalStore = (...a) => globalThis.__sbProbeReact.useSyncExternalStore(...a);
export const useEffect = (...a) => globalThis.__sbProbeReact.useEffect(...a);
export const useCallback = (f) => f;
export const useLayoutEffect = () => {};
export const useMemo = (f) => f();
export const useRef = (v) => ({ current: v });
export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];`,
  );
  writeFileSync(join(dir, "stub.mjs"), `export const BreakFixPanel = () => null; export const BreakFixResultBanner = () => null; export const breakMatchKey = () => ""; export const classifyBreakFix = () => ({ kind: "code", reason: "" }); export const codeBreakReason = () => ""; export const groupStoryBreaks = () => []; export const findingCategory = () => null; export const isDevTodoFinding = () => false; export const isProblem = () => false; export const plainBreak = () => null; export const taskWords = () => ({}); export const noStorybookReason = () => ({ why: "", ask: null }); export const vsListProjectMedia = async () => ({}); export const entityTarget = () => null; export const opensWhen = () => []; export const placesOf = () => []; export const playerKnows = () => ({ met: [], done: [], places: [] }); export const questReadingOrder = () => []; export const routeTo = () => null; export const StationSubbar = ({ children }) => children ?? null; export const useStationFrameTitle = () => {}; export const useStationMockFrame = () => false; export const useSkin = () => false; export const usePhoneBackLayer = () => {}; export const navigateFromPhoneLayers = (fn) => fn(false); export const withoutPhoneLayers = (s) => s; export const isPhoneBackPop = () => false; export const createPortal = () => null; export const MermaidView = () => null; export const rootZoom = () => 1; export const ProjectTabs = () => null; export const SB_CATEGORIES = []; export const SB_CATEGORY_LABEL = {}; export const NO_STORYBOOK = ""; export const SB_CATEGORY_HELP = {}; export const auditSignalTarget = () => ({}); export const signalCard = () => ({ target: {} }); export const auditCounts = () => null; export const buildTextChanges = () => null; export const canMarkChangesSeen = () => false; export const buildListItems = () => []; export const chainToMermaid = () => ({}); export const checkLabel = () => ""; export const plainText = (s) => s; export const characterViews = () => []; export const groupCharacterViews = () => ({ traders: [], squad: [], screens: [] }); export const speakerKeyOf = () => null; export const countByCategory = () => ({}); export const entityCard = () => ({}); export const entityNavTarget = () => null; export const filterItems = () => []; export const fmtSource = () => ""; export const fmtWindow = () => ""; export const indexEntities = () => ({}); export const interpretLoad = () => ({}); export const interpretRefresh = () => ({}); export const locationView = () => ({}); export const questChains = () => []; export const shortSha = () => ""; export const describeFreshness = () => ({}); export const refDisplayLabel = (r) => r; export const snapshotUrl = (p) => \`/api/storybook/\${p}\`; export const toggleCategory = () => new Set(); export const cleanTodo = (s) => s; export const StorybookHome = () => null; export const StorybookVault = () => null; export const createDefaultVaultUiState = () => ({ unchecked: new Set(), picks: {}, lastShownReady: {}, lastShownConflicts: {}, changedSinceLooked: new Set(), openGroups: { ready: true, conflicts: true, seen: true }, scrollTop: 0 }); export const StorybookText = () => null; export const buildReviewRows = () => []; export const entityKey = () => ""; export const StorybookItems = () => null; export const StorybookGlossary = () => null; export const StorybookArc = () => null; export const CharacterSheet = () => null; export const EnemySheet = () => null; export const MapSheet = () => null; export const FINDING_SCOPE_HELP = {}; export const FINDING_SCOPE_LABEL = {}; export const problemCount = () => 0; export const scopeCounts = () => ({}); export const scopeItems = () => []; export const effectiveScope = (s) => s; export const partitionDismissedItems = (items) => ({ active: items, dismissed: [] }); export const CHECK_REASON_MAX_LEN = 240; export const MarkBatch = () => null; export const MarkButtons = () => null; export const MarksBar = () => null; export const AuthorResultBanner = () => null; export const useMarks = () => ({ stateOf: () => ({ kind: "none" }), state: { marks: [] } }); export const applyLiveMarks = (p) => p; export const statusBucket = () => "todo"; export const liveLineBucket = () => "todo"; export const StorybookGuide = () => null; export const setGuideDismissed = () => {}; export const shouldAutoOpenGuide = () => false; export const EMPTY_SB_SEL = { home: null, review: null, quests: null, world: null, cast: null, items: null, problems: null, glossary: null }; export const initialSbNav = () => ({ tab: "home", sel: EMPTY_SB_SEL, questMode: "arcs", scope: "problems", checks: null, scrollTop: 0, depth: 0, fromTab: null }); export const isSameSbNav = () => false; export const nextSbNav = (c) => c; export const readSbNav = () => null; export const sheetBackLabel = () => null; export const sbCloseSteps = () => ({ go: 0, strip: true }); export const hasSessionError = () => false; export const buildAdoptMark = () => null; export const buildAdoptMarksForGroup = () => []; export const prepareAdoptGroup = () => ({ batch: [], notice: null }); export const matchSuggestions = () => ({ exists: false, judge: null, efiSha: null, createdAt: null, byRowId: new Map(), openCount: 0, staleCount: 0, resolvedCount: 0, dismissedCount: 0 });`);

  writeFileSync(
    join(dir, "darkroomNavigation.mjs"),
    `export const closeDarkroom = () => {};
export const getDarkroomTarget = () => null;
export const takeDarkroomReplace = () => false;`,
  );

  writeFileSync(
    join(dir, "blueprintNavigation.mjs"),
    `export const closeBlueprint = () => {};
export const getBlueprintTarget = () => null;
export const takeBlueprintReplace = () => false;`,
  );
  // Registry stub: settled by default; a test can unsettle it and settle it later (notifying subscribers, like refreshTeams).
  const teamsState = globalThis.__sbProbeTeams = { settled: true, listeners: new Set() };
  writeFileSync(join(dir, "studio.mjs"), `export const TEAMS = [{ id: "studio", studioEnabled: true }];
export const getTeams = () => TEAMS;
export const useTeams = () => 0;
const state = globalThis.__sbProbeTeams;
export const teamsSettledNow = () => state.settled;
export const subscribeTeams = (fn) => { state.listeners.add(fn); return () => state.listeners.delete(fn); };
export const StudioWorkspace = () => null;`);
  // The real Studio URL parser (cold ?squad=…&ws=storybook finding links), not a stub of it.
  writeFileSync(join(dir, "studioGraphModel.mjs"), transformSync("studioGraphModel.ts",
    readFileSync(new URL("../src/storybook/studioGraphModel.ts", import.meta.url), "utf8"), { lang: "ts" }).code);
  const settleTeams = () => { teamsState.settled = true; for (const fn of [...teamsState.listeners]) fn(); };

  writeFileSync(join(dir, "storybookReadBackoff.mjs"), transformSync("storybookReadBackoff.ts",
    readFileSync(new URL("../src/storybookReadBackoff.ts", import.meta.url), "utf8"), { lang: "ts" }).code);
  const sbCode = transformSync("StorybookView.tsx", readFileSync(new URL("../src/StorybookView.tsx", import.meta.url), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } })
    .code.replace(/^/, `import React from "./react.mjs";\n`)
    .replace(/import "\.\/storybook\.css";\n?/, "")
    .replace(/from "\.\/darkroomNavigation"/g, `from "./darkroomNavigation.mjs"`)
    .replace(/from "\.\/blueprintNavigation"/g, `from "./blueprintNavigation.mjs"`)
    .replace(/from "\.\/storybookReadBackoff"/g, `from "./storybookReadBackoff.mjs"`)
    .replace(/from "react"/g, `from "./react.mjs"`)
    .replace(/from "\.\/(teams|storybook\/StudioWorkspace)"/g, `from "./studio.mjs"`)
    .replace(/from "\.\/storybook\/studioGraphModel"/g, `from "./studioGraphModel.mjs"`)
    .replace(/from "(react-dom|\.\/MermaidView|\.\/pinMenuPlace|\.\/storybookLogic|\.\/storybookPlain|\.\/vsFiles|\.\/ProjectTabs|\.\/StorybookHome|\.\/StorybookVault|\.\/StorybookText|\.\/storybookReview|\.\/StorybookItems|\.\/StorybookGlossary|\.\/StorybookArc|\.\/StorybookSheet|\.\/StorybookMarks|\.\/storybookMarksLogic|\.\/storybookPlaythrough|\.\/storybookProgressLogic|\.\/storybookSuggestionsLogic|\.\/StorybookGuide|\.\/storybookGuideLogic|\.\/StorybookBreakFix|\.\/storybookBreakFixLogic|\.\/ShellV2StationFrame|\.\/useSkin|\.\/phoneBack)"/g, `from "./stub.mjs"`);
  writeFileSync(join(dir, "StorybookView.mjs"), sbCode);

  let mod;
  const loadMod = async () => { if (!mod) mod = await import(pathToFileURL(join(dir, "StorybookView.mjs")).href); return mod; };
  const flush = () => new Promise((r) => setImmediate(r));

  function mountHook(hook, projectId) {
    const inst = { deps: null, cleanup: null, unsub: null, notifies: 0, value: false };
    const render = (id = projectId) => {
      projectId = id;
      runtime.active = inst;
      try { inst.value = hook(projectId); } finally { runtime.active = null; }
      return inst.value;
    };
    const unmount = () => {
      if (typeof inst.cleanup === "function") { inst.cleanup(); inst.cleanup = null; }
      if (typeof inst.unsub === "function") { inst.unsub(); inst.unsub = null; }
    };
    render(projectId);
    return { inst, render, unmount };
  }

  test("an opted-in Squad can open Studio without a legacy adapter probe", async () => {
    const { useStorybookMissing, useStorybookPresent } = await loadMod();
    const before = fetchCalls.length;
    const missing = mountHook(useStorybookMissing, "studio");
    const present = mountHook(useStorybookPresent, "studio");
    assert.equal(missing.inst.value, false);
    assert.equal(present.inst.value, true);
    assert.equal(fetchCalls.length, before);
    missing.unmount();
    present.unmount();
  });

  test("probes wait for the registry to settle, then run once (Studio Squads still skip)", async () => {
    const { probeStorybook, useStorybookPresent } = await loadMod();
    fetchCalls.length = 0;
    fetchHandler = async () => ({ ok: true, status: 200 });
    teamsState.settled = false;
    assert.equal(probeStorybook("cold-efi"), false);
    assert.equal(probeStorybook("studio"), false);
    const hook = mountHook(useStorybookPresent, "cold-efi-2");
    assert.equal(fetchCalls.length, 0, "no HEAD before the registry settles");
    settleTeams();
    await flush();
    assert.deepEqual(fetchCalls.map(({ url, init }) => `${init.method} ${url}`).sort(), [
      "HEAD /api/storybook/cold-efi-2?probe=1",
      "HEAD /api/storybook/cold-efi?probe=1",
    ]);
    assert.equal(teamsState.listeners.size, 0, "the one-shot settle listener is removed");
    assert.equal(hook.render(), true);
    hook.unmount();
  });

  test("5xx / network error → window focus → re-probe → 200 flips useStorybookPresent to true", async () => {
    const { useStorybookPresent } = await loadMod();
    fetchCalls.length = 0;
    fakeNow = 10_000;
    fetchHandler = async () => ({ ok: false, status: 503 });

    const h = mountHook(useStorybookPresent, "proj-focus-5xx");
    assert.equal(h.inst.value, false);
    assert.equal(fetchCalls.length, 1);
    await flush();
    assert.equal(h.render(), false);

    // Server recovers; after throttle window, window focus triggers re-probe.
    fakeNow += 5_000;
    fetchHandler = async () => ({ ok: true, status: 200 });
    fire(winListeners, "focus");
    assert.equal(fetchCalls.length, 2);
    await flush();
    assert.equal(h.render(), true);
    assert.ok(h.inst.notifies >= 2, "subscriber notified on resolution");
    h.unmount();
  });

  test("network rejection → visibilitychange (only when visible) → re-probe → 404 flips useStorybookMissing to true", async () => {
    const { useStorybookMissing } = await loadMod();
    fetchCalls.length = 0;
    fakeNow = 20_000;
    fetchHandler = async () => { throw new Error("offline"); };

    const h = mountHook(useStorybookMissing, "proj-vis-neterr");
    assert.equal(fetchCalls.length, 1);
    await flush();
    assert.equal(h.render(), false);

    // Hidden transition must not re-probe (even after throttle window).
    fakeNow += 5_000;
    visibilityState = "hidden";
    fire(docListeners, "visibilitychange");
    assert.equal(fetchCalls.length, 1);

    // Visible transition re-probes and caches definite 404.
    visibilityState = "visible";
    fetchHandler = async () => ({ ok: false, status: 404 });
    fire(docListeners, "visibilitychange");
    assert.equal(fetchCalls.length, 2);
    await flush();
    assert.equal(h.render(), true);
    h.unmount();
  });

  test("first retry immediately after initial failure is throttled for 5s (idea-1047)", async () => {
    const { useStorybookPresent, ensureStorybookProbe, isStorybookMissing } = await loadMod();
    fetchCalls.length = 0;
    fakeNow = 25_000;
    fetchHandler = async () => ({ ok: false, status: 503 });

    const h5xx = mountHook(useStorybookPresent, "proj-init-throttle-5xx");
    assert.equal(fetchCalls.length, 1);
    await flush();
    assert.equal(isStorybookMissing("proj-init-throttle-5xx"), false);

    // First focus / visibilitychange / ensureStorybookProbe right after initial 5xx failure must be throttled.
    fire(winListeners, "focus");
    visibilityState = "visible";
    fire(docListeners, "visibilitychange");
    ensureStorybookProbe("proj-init-throttle-5xx");
    assert.equal(fetchCalls.length, 1);

    // Still throttled at +4999ms.
    fakeNow = 29_999;
    fire(winListeners, "focus");
    ensureStorybookProbe("proj-init-throttle-5xx");
    assert.equal(fetchCalls.length, 1);

    // Allowed at +5000ms.
    fakeNow = 30_000;
    fetchHandler = async () => ({ ok: true, status: 200 });
    fire(winListeners, "focus");
    assert.equal(fetchCalls.length, 2);
    await flush();
    assert.equal(h5xx.render(), true);
    h5xx.unmount();

    // Same for initial network rejection.
    fetchCalls.length = 0;
    fakeNow = 31_000;
    fetchHandler = async () => { throw new Error("net-down"); };
    const hNet = mountHook(useStorybookPresent, "proj-init-throttle-net");
    assert.equal(fetchCalls.length, 1);
    await flush();
    fire(winListeners, "focus");
    ensureStorybookProbe("proj-init-throttle-net");
    assert.equal(fetchCalls.length, 1);
    fakeNow = 36_000;
    fetchHandler = async () => ({ ok: false, status: 404 });
    ensureStorybookProbe("proj-init-throttle-net");
    assert.equal(fetchCalls.length, 2);
    await flush();
    assert.equal(isStorybookMissing("proj-init-throttle-net"), true);
    hNet.unmount();
  });

  test("repeated probe failures back off independently across projects and callers", async () => {
    const { useStorybookPresent, ensureStorybookProbe, probeStorybook } = await loadMod();
    fetchCalls.length = 0;
    fakeNow = 40_000;
    fetchHandler = async () => ({ ok: false, status: 502 });

    const hA = mountHook(useStorybookPresent, "proj-throttle-a");
    const hB = mountHook(useStorybookPresent, "proj-throttle-b");
    assert.equal(fetchCalls.length, 2);
    await flush();

    // Advance past initial failure throttle; focus re-probes both projects (both fail again).
    fakeNow = 45_000;
    fire(winListeners, "focus");
    assert.equal(fetchCalls.length, 4);
    await flush();

    // Within 5s: focus and visibilitychange are both throttled (no spam).
    fakeNow += 2_000;
    fire(winListeners, "focus");
    visibilityState = "visible";
    fire(docListeners, "visibilitychange");
    assert.equal(fetchCalls.length, 4);

    // At +4999ms: still throttled.
    fakeNow = 49_999;
    fire(winListeners, "focus");
    assert.equal(fetchCalls.length, 4);

    // The second failure doubles the cooldown, including for direct probe callers.
    fakeNow = 50_000;
    probeStorybook("proj-throttle-a");
    ensureStorybookProbe("proj-throttle-b");
    fire(winListeners, "focus");
    assert.equal(fetchCalls.length, 4);

    fakeNow = 55_000;
    fetchHandler = async (url) => (url.includes("proj-throttle-a") ? { ok: true, status: 200 } : { ok: false, status: 502 });
    fire(winListeners, "focus");
    assert.equal(fetchCalls.length, 6);
    await flush();
    assert.equal(hA.render(), true);
    assert.equal(hB.render(), false);

    fakeNow = 75_000;
    fire(winListeners, "focus");
    assert.equal(fetchCalls.length, 7);
    assert.match(fetchCalls.at(-1).url, /proj-throttle-b/);
    await flush();

    hA.unmount();
    hB.unmount();
  });

  test("CommandPalette does not call probeStorybook during render (idea-1047)", () => {
    const cp = readFileSync(new URL("../src/CommandPalette.tsx", import.meta.url), "utf8");
    assert.ok(!cp.includes("probeStorybook"), "CommandPalette must not import or call probeStorybook");
    assert.ok(cp.includes("isStorybookMissing("), "CommandPalette reads pure isStorybookMissing cache");
    assert.ok(cp.includes("useStorybookProbes("), "CommandPalette triggers throttled probes via effect hook");
  });

  test("no re-probe after a definite answer (200 or 404)", async () => {
    const { useStorybookPresent, useStorybookMissing } = await loadMod();
    fetchCalls.length = 0;
    fakeNow = 50_000;

    fetchHandler = async () => ({ ok: true, status: 200 });
    const hPresent = mountHook(useStorybookPresent, "proj-def-200");
    fetchHandler = async () => ({ ok: false, status: 404 });
    const hMissing = mountHook(useStorybookMissing, "proj-def-404");
    assert.equal(fetchCalls.length, 2);
    await flush();
    assert.equal(hPresent.render(), true);
    assert.equal(hMissing.render(), true);

    // Advance well past throttle window and fire both events: zero extra fetches.
    fakeNow += 60_000;
    fire(winListeners, "focus");
    visibilityState = "visible";
    fire(docListeners, "visibilitychange");
    assert.equal(fetchCalls.length, 2);

    hPresent.unmount();
    hMissing.unmount();
  });

  test("unmount cleans up focus and visibilitychange listeners", async () => {
    const { useStorybookPresent } = await loadMod();
    fetchCalls.length = 0;
    fakeNow = 120_000;
    fetchHandler = async () => ({ ok: false, status: 500 });

    const beforeWin = winListeners.get("focus")?.size ?? 0;
    const beforeDoc = docListeners.get("visibilitychange")?.size ?? 0;
    const h = mountHook(useStorybookPresent, "proj-unmount");
    assert.equal(winListeners.get("focus")?.size ?? 0, beforeWin + 1);
    assert.equal(docListeners.get("visibilitychange")?.size ?? 0, beforeDoc + 1);
    await flush();

    h.unmount();
    assert.equal(winListeners.get("focus")?.size ?? 0, beforeWin);
    assert.equal(docListeners.get("visibilitychange")?.size ?? 0, beforeDoc);

    // Subsequent events must not re-probe the unmounted project.
    fire(winListeners, "focus");
    visibilityState = "visible";
    fire(docListeners, "visibilitychange");
    assert.equal(fetchCalls.length, 1);
  });
});

describe("V2 Home + findings split", () => {
  const items = L.buildListItems(snap);
  test("scopes: problems exclude the text inventory; badge = problems", () => {
    const c = L.scopeCounts(items);
    assert.equal(c.problems + c.coverage + c.other + c.text + c.toolong + c.dev, items.length);
    assert.equal(c.all, items.length);
    assert.equal(L.problemCount(items), c.problems);
    assert.ok(L.scopeItems(items, "problems").every((i) => i.category !== "unreviewed"));
    assert.ok(L.scopeItems(items, "text").every((i) => i.category === "unreviewed"));
  });
  test("story issues = coherence checks only (W4: #11 and #7 info moved to Other checks)", () => {
    const story = L.scopeItems(items, "story");
    const isStory = (i) => ["#4", "#7", "#12", "#19"].includes(i.check) && !(i.check === "#7" && i.severity === "info");
    assert.ok(story.every(isStory));
    assert.equal(story.length, items.filter(isStory).length);
  });
  test("W4 friction 2: Problems scope includes #5/#19/#7-warn and moves #11 and #7-info to Other checks", () => {
    const mk = (check, severity, entityRef = { kind: "enemy", id: "e1" }) => ({
      key: `${check}:${severity}`, category: L.findingCategory(check), check, severity, msg: check, entityRef, source: null, dev: L.isDevTodoFinding({ check, entityRef }),
    });
    const list = [
      mk("#1", "error"), mk("#2", "warn"), mk("#5", "warn"), mk("#13", "warn"),
      mk("#4", "warn"), mk("#7", "warn"), mk("#12", "warn"), mk("#19", "warn"),
      mk("#7", "info"), mk("#11", "info"), mk("#3", "warn"), mk("#6", "warn"), mk("#9", "warn"), mk("#10", "warn"), mk("#14", "info"), mk("#16", "info"), mk("#17", "info"),
      mk("#8", "info"), mk("#15", "info"),
      mk("#18", "warn"),
      mk("#8", "info", null),
    ];
    assert.deepEqual(L.scopeItems(list, "problems").map((i) => i.key), ["#1:error", "#2:warn", "#5:warn", "#13:warn", "#4:warn", "#7:warn", "#12:warn", "#19:warn"]);
    assert.deepEqual(L.scopeItems(list, "other").map((i) => i.key), ["#7:info", "#11:info", "#3:warn", "#6:warn", "#9:warn", "#10:warn", "#14:info", "#16:info", "#17:info"]);
    assert.deepEqual(L.scopeItems(list, "coverage").map((i) => i.key), ["#8:info", "#15:info"]);
    assert.deepEqual(L.scopeItems(list, "toolong").map((i) => i.key), ["#18:warn"]);
    assert.deepEqual(L.scopeItems(list, "dev").map((i) => i.key), ["#8:info"]);
    const sc = L.scopeCounts(list);
    assert.equal(sc.problems, 8);
    assert.equal(sc.other, 9);
    assert.equal(sc.problems + sc.coverage + sc.other + sc.text + sc.toolong + sc.dev, list.length);
  });
  test("kind counts, audit counts, kind→tab", () => {
    const k = L.kindCounts(snap.entities);
    assert.equal(k.reduce((a, x) => a + x.n, 0), snap.entities.length);
    assert.equal(L.auditCounts(undefined), null);
    assert.deepEqual(L.auditCounts([{ signal: "coverage" }, { signal: "coverage" }, { signal: "bogus" }]), { coverage: 2, integrity: 0, cohesion: 0, signoff: 0 });
    assert.equal(L.kindTab("location"), "world");
    assert.equal(L.kindTab("trader"), "cast");
    assert.equal(L.kindTab("enemy"), "cast");
    assert.equal(L.kindTab("item"), "items");
    assert.equal(L.kindTab("line"), "review");
    assert.equal(L.kindTab("unknown_kind"), null);

    // V4: mermaidLabel preserves apostrophes
    assert.equal(L.mermaidLabel("Someone Else's Gear"), "Someone Else's Gear");

    // V4: #13/#14/#15 categories
    assert.equal(L.findingCategory("#13"), "broken");
    assert.equal(L.findingCategory("#14"), "inconsistent");
    assert.equal(L.findingCategory("#15"), "missing");

    // V4: entityNavTarget & auditSignalTarget
    const mk = (id, kind) => ({ id, kind, display: id, aliases: [], source: { path: "x.json", line: 1 }, links: [], production: null, data: {} });
    assert.deepEqual(L.entityNavTarget(mk("harbor", "location")), { tab: "world", sel: "harbor" });
    assert.deepEqual(L.entityNavTarget(mk("scav", "enemy")), { tab: "cast", sel: "enemy:scav" });
    assert.deepEqual(L.entityNavTarget(mk("casing", "item")), { tab: "items", sel: "casing" });
    assert.deepEqual(L.auditSignalTarget("integrity"), { tab: "problems", scope: "problems", category: "broken" });
    assert.deepEqual(L.auditSignalTarget("cohesion"), { tab: "problems", scope: "all", category: "inconsistent" });
    assert.deepEqual(L.auditSignalTarget("coverage"), { tab: "problems", scope: "coverage", category: null });
    assert.deepEqual(L.auditSignalTarget("signoff"), { tab: "review", scope: "text", category: null });
  });
  test("shell: fixed tab slots, Home default, unbuilt slots hidden", () => {
    const v = readFileSync(new URL("../src/StorybookView.tsx", import.meta.url), "utf8");
    const ids = [...v.matchAll(/\{ id: "(\w+)", label: "[^"]+", built: (true|false) \}/g)].map((m) => `${m[1]}:${m[2]}`);
    assert.deepEqual(ids, ["home:true", "review:true", "quests:true", "world:true", "cast:true", "items:true", "problems:true", "glossary:true"]);
    assert.match(v, /useState<Tab>\("home"\)/);
    // regression: Problems and Review keep separate filters (a shared Set made Review show "No findings match"); V3: Review's live inside StorybookText
    assert.match(v, /<StorybookText rows=\{reviewRows\}/);
    assert.ok(!/activeReview/.test(v), "Review has no findings category Set");
    assert.match(v, /active=\{activeProblems\} setActive=\{setActiveProblems\}/);
    assert.ok(!/active=\{active\}/.test(v), "no shared active Set");
  });
  test("story copy matches STORY_CHECKS", () => {
    assert.ok(!/impossible|duplicate lines/.test(L.FINDING_SCOPE_HELP.story));
  });
  test("W3 rider 1: groupCharacterViews splits Traders / Squad / Screens and labels the 2 Squad chips", () => {
    const mkChar = (id, kind, speaker, n) => ({ id, kind, speaker, card: null, entity: null, lines: Array(n).fill({}), inferred: 0 });
    const g = L.groupCharacterViews([
      mkChar("system:raids", "system", "Raids", 100),
      mkChar("system:squad", "system", "Squad", 93),
      mkChar("party:squad", "party", "Squad", 51),
      mkChar("trader:doc", "trader", "Doc", 16),
      mkChar("squad:doc", "squad", "Saint", 6),
      mkChar("narrator:narrator", "narrator", "Narrator", 5),
    ]);
    assert.deepEqual(g.traders.map((c) => c.id), ["trader:doc"]);
    assert.deepEqual(g.squad.map((c) => [c.id, c.speaker]), [["party:squad", "Squad (party)"], ["squad:doc", "Saint"]]);
    assert.deepEqual(g.screens.map((c) => [c.id, c.speaker]), [["system:raids", "Raids"], ["system:squad", "Squad screen"], ["narrator:narrator", "Narrator"]]);
  });
  test("W3 rider 3: playItemLabel uses rendered title; partitionPlayOrder separates unordered entries per trader", () => {
    const ents = [
      { id: "popper", kind: "trader", display: "Popper", aliases: [], source: { path: "t.json", line: 1 }, links: [], production: null, data: { level_0: true } },
      { id: "broker", kind: "trader", display: "The Broker", aliases: [], source: { path: "t.json", line: 2 }, links: [], production: null, data: { level_0: false } },
      { id: "c1", kind: "contract", display: "c1", aliases: [], source: { path: "c.json", line: 1 }, links: [], production: null, data: { trader: "popper", rendered: { title: "Deliver 5 × Scrap for Popper" } } },
      { id: "c2", kind: "contract", display: "c2", aliases: [], source: { path: "c.json", line: 2 }, links: [], production: null, data: { trader: "popper", rendered: { title: "High rep contract" } } },
    ];
    const localIdx = L.indexEntities(ents);
    const arc = {
      arcs: [
        { trader: "popper", display: "Popper", level_0: true, steps: [], chain_rep: 0.2, reactions: [] },
        { trader: "broker", display: "The Broker", level_0: false, steps: [], chain_rep: 0.2, reactions: [] },
      ],
      playOrder: [
        { pos: 1, kind: "contract", id: "c1", label: "c1", trader: "popper", stage: 0, gates: [], basis: [] },
        { pos: 2, kind: "quest_step", id: "broker_1", label: "Fine Tolerances", trader: "broker", stage: 0, gates: [{ type: "trader_unlock", id: "broker" }], basis: [] },
        { pos: 3, kind: "quest_step", id: "broker_2", label: "Step 2", trader: "broker", stage: 0, gates: [{ type: "prev_step", id: "broker_1" }], basis: [] },
        { pos: 4, kind: "contract", id: "c2", label: "c2", trader: "popper", stage: 1, gates: [{ type: "rep", trader: "popper", rep: 0.9 }], basis: [] },
      ],
      gaps: [{ kind: "contract", id: "c2", why: "rep above chain" }, { kind: "trader", id: "broker", why: "level_0 false" }],
      notDerivable: [],
      tiedStages: [],
    };
    assert.equal(L.playItemLabel(arc.playOrder[0], localIdx), "Deliver 5 × Scrap for Popper");
    const part = L.partitionPlayOrder(arc, localIdx);
    assert.deepEqual(part.ordered.map((p) => [p.pos, p.id]), [[1, "c1"]]);
    assert.equal(part.unorderedCount, 3);
    assert.deepEqual(part.unordered.map((g) => [g.display, g.items.map((i) => i.id)]), [
      ["Popper", ["c2"]],
      ["The Broker", ["broker_1", "broker_2"]],
    ]);
  });

  test("V7 minor 2 (idea-1172): in-Storybook nav history state, sheet breadcrumb, and scroll round-trip", () => {
    const s0 = L.initialSbNav();
    assert.equal(s0.tab, "home");
    assert.equal(s0.depth, 0);
    assert.equal(L.sheetBackLabel(s0), null);

    // Home -> Quests (Play order, trader selected)
    const s1 = L.nextSbNav(s0, { tab: "quests", questMode: "order", sel: { quests: "fence" } });
    assert.equal(s1.tab, "quests");
    assert.equal(s1.questMode, "order");
    assert.equal(s1.sel.quests, "fence");
    assert.equal(s1.depth, 1);
    assert.equal(s1.fromTab, "home");
    assert.equal(L.sheetBackLabel(s1), null, "Quests is not a sheet tab, so no sheet breadcrumb");

    // Quests -> World sheet (Harbor District)
    const s2 = L.nextSbNav(s1, { tab: "world", sel: { world: "harbor_district" } });
    assert.equal(s2.tab, "world");
    assert.equal(s2.sel.world, "harbor_district");
    assert.equal(s2.sel.quests, "fence", "previous tab selection preserved");
    assert.equal(s2.depth, 2);
    assert.equal(s2.fromTab, "quests");
    assert.equal(L.sheetBackLabel(s2), "← Quests");

    // Same-tab sheet switch (World: Harbor District -> Sealed Vault): the crumb names what Back returns to (the previous sheet)
    const s3 = L.nextSbNav(s2, { tab: "world", sel: { world: "sealed_vault" } });
    assert.equal(s3.depth, 3);
    assert.equal(s3.fromTab, "world");
    assert.equal(s3.fromSel, "harbor_district");
    assert.equal(L.sheetBackLabel(s3), "← harbor_district");
    assert.equal(L.sheetBackLabel(s3, (t, id) => (id === "harbor_district" ? "Harbor District" : null)), "← Harbor District");
    assert.equal(L.sheetBackLabel({ ...s3, depth: 0 }), null, "no crumb when the previous entry is outside Storybook");

    // World -> Items sheet sets ← World breadcrumb
    const s4 = L.nextSbNav(s3, { tab: "items", sel: { items: "scrap_metal" } });
    assert.equal(L.sheetBackLabel(s4), "← World");

    // New-look station: the entry also remembers the story map or the tabs. The full-page state never gains the field.
    assert.equal("view" in s4, false);
    const map = { ...L.initialSbNav(), view: "map" };
    const items = L.nextSbNav(map, { tab: "items", view: "tabs" });
    assert.equal(L.sheetBackLabel(items), "← Story map");
    assert.equal(L.isSameSbNav(map, { ...map, view: "tabs" }), false, "map to tabs is a move even on the same tab");
    assert.deepEqual(L.readSbNav({ sbNav: items }), items);
    const junk = L.readSbNav({ sbNav: { ...items, view: "nope", fromView: 3 } });
    assert.equal("view" in junk || "fromView" in junk, false);

    // Same-state navigation is detected as no-op
    assert.equal(L.isSameSbNav(s4, L.nextSbNav(s4, { tab: "items", sel: { items: "scrap_metal" } })), true);
    assert.equal(L.isSameSbNav(s4, L.nextSbNav(s4, { tab: "items", sel: { items: "iron_bar" } })), false);

    // history.state round-trip preserves scrollTop, depth, questMode, sel, fromTab
    const saved = L.readSbNav({ sb: "efi", sbNav: { ...s2, scrollTop: 1420 } });
    assert.deepEqual(saved, { ...s2, scrollTop: 1420 });
    assert.equal(L.readSbNav(null), null);
    assert.equal(L.readSbNav({ sb: "efi" }), null);

    // Structural check: StorybookView pushes history entries, restores scrollTop on popstate, and renders the sheet breadcrumb
    const v = readFileSync(new URL("../src/StorybookView.tsx", import.meta.url), "utf8");
    assert.ok(v.includes("history.pushState({ sb: projectId, sbNav: next }"), "pushes real history entries for in-Storybook nav");
    assert.ok(v.includes('data-testid="sb-sheet-crumb"') && v.includes('data-testid="sb-sheet-back"'), "renders sheet breadcrumb");
    assert.ok(v.includes("sbCloseSteps(mine, depth, replace)") && v.includes("if (steps.go === -1) history.back();") && v.includes("history.go(steps.go)"), "closeStorybook uses history.back() for 1-step rewind and history.go() for nested depth");
  });

  test("V7 review fix: closeStorybook history math (pushed open, cold link, reload, replace mode)", () => {
    // pushed open: one jump past every Storybook entry (depth nav entries + the open entry) to the app's entry
    assert.deepEqual(L.sbCloseSteps(true, 0, false), { go: -1, strip: false });
    assert.deepEqual(L.sbCloseSteps(true, 1, false), { go: -2, strip: false });
    assert.deepEqual(L.sbCloseSteps(true, 3, false), { go: -4, strip: false });
    // cold deep link: no app entry beneath; rewind depth steps to the first Storybook entry, then strip it
    assert.deepEqual(L.sbCloseSteps(false, 0, false), { go: 0, strip: true });
    assert.deepEqual(L.sbCloseSteps(false, 1, false), { go: -1, strip: true });
    assert.deepEqual(L.sbCloseSteps(false, 3, false), { go: -3, strip: true });
    // reload mid-session is the same shape as a cold link (module state lost, depth from history.state)
    assert.deepEqual(L.sbCloseSteps(false, 2, false), { go: -2, strip: true });
    // replace mode: synchronous strip only, never an async go() that would undo the navigation pushed next
    assert.deepEqual(L.sbCloseSteps(true, 2, true), { go: 0, strip: true });
    assert.deepEqual(L.sbCloseSteps(false, 2, true), { go: 0, strip: true });
  });

  test("V7 minor 4 (idea-1173): Home audit tile legends reconcile Problems / Other checks / Coverage / Text to review", () => {
    const mk = (check, severity, category, entityRef = { kind: "item", id: "x" }) => ({
      key: `${check}:${severity}:${Math.random()}`, category, check, severity, msg: "", entityRef, source: null, dev: false,
    });
    const list = [
      // Integrity: 2 in Problems (#5 broken) + 3 in Other checks (#7 info x1, #14 orphan x2)
      mk("#5", "warn", "broken"), mk("#5", "warn", "broken"),
      mk("#7", "info", "inconsistent"), mk("#14", "info", "inconsistent"), mk("#14", "info", "inconsistent"),
      // Cohesion: 1 in Problems (#4 story) + 2 in Other checks (#3 drift, #11 lexical)
      mk("#4", "warn", "inconsistent"), mk("#3", "warn", "inconsistent"), mk("#11", "info", "inconsistent"),
      // Coverage: 2 #15 + 1 #8 = 3 total Coverage
      mk("#15", "info", "missing"), mk("#15", "info", "missing"), mk("#8", "info", "missing"),
      // Text to review / Sign-off: 2 unreviewed lines
      mk(null, "info", "unreviewed", { kind: "line", id: "l1" }),
      mk(null, "info", "unreviewed", { kind: "line", id: "l2" }),
    ];
    const audit = { coverage: 5, integrity: 5, cohesion: 3, signoff: 6 };

    const cov = L.signalCard("coverage", list, audit);
    assert.equal(cov.n, 2);
    assert.equal(cov.legend, "Counts 2 of 3 Coverage rows (#15 items without story).");
    assert.match(cov.action, /Problems → Coverage/);

    const integ = L.signalCard("integrity", list, audit);
    assert.equal(integ.n, 5);
    assert.equal(integ.legend, "Counts 2 in Problems + 3 in Other checks.");
    const legendSum = (c) => [...c.legend.matchAll(/(\d+) (?:in )?[A-Z]/g)].reduce((a, m) => a + Number(m[1]), 0);
    assert.equal(legendSum(integ), integ.n, "legend parts sum to the tile number");
    // extra buckets (Too long) are named so the parts still sum to n
    const withLong = [...list, { ...mk("#11", "info", "toolong"), key: "tl1" }, { ...mk("#3", "info", "toolong"), key: "tl2" }];
    const cohLong = L.signalCard("cohesion", withLong, { ...audit, cohesion: 5 });
    assert.equal(legendSum(cohLong), cohLong.n);
    assert.match(cohLong.legend, /\+ 2 Too long/);
    assert.match(integ.action, /Problems \(Integrity filter\)/);

    const coh = L.signalCard("cohesion", list, audit);
    assert.equal(coh.n, 3);
    assert.equal(coh.legend, "Counts 1 in Problems + 2 in Other checks.");
    assert.match(coh.action, /Problems \(Cohesion filter\)/);

    const sign = L.signalCard("signoff", list, audit);
    assert.equal(sign.n, 2);
    assert.equal(sign.rest, 4);
    assert.equal(sign.legend, "Same 2 lines as Text to review above (+4 non-text assets).");
    assert.match(sign.action, /Review → Unreviewed/);

    const signNoRest = L.signalCard("signoff", list, { ...audit, signoff: 2 });
    assert.equal(signNoRest.legend, "Same 2 lines as Text to review above.");

    // Structural check: StorybookHome renders both the legend and action cue on every signal tile
    const home = readFileSync(new URL("../src/StorybookHome.tsx", import.meta.url), "utf8");
    assert.ok(home.includes('data-testid={`sb-signal-legend-${s}`}'), "Home renders signal legend");
    assert.ok(home.includes('data-testid={`sb-signal-act-${s}`}'), "Home renders signal action cue");
  });

  test("sb-freshness-ref: formatRelativeAge, describeFreshness, refDisplayLabel, snapshotUrl", () => {
    const now = Date.parse("2026-12-26T12:00:00Z");
    assert.equal(L.formatRelativeAge("2026-12-26T11:59:30Z", now), "just now");
    assert.equal(L.formatRelativeAge("2026-12-26T11:48:00Z", now), "12m ago");
    assert.equal(L.formatRelativeAge("2026-12-25T17:00:00Z", now), "19h ago");
    assert.equal(L.formatRelativeAge("2026-12-23T12:00:00Z", now), "3d ago");
    assert.equal(L.formatRelativeAge("2026-10-20T12:00:00Z", now), "2mo ago");
    assert.equal(L.formatRelativeAge("2024-12-01T12:00:00Z", now), "2y ago");
    assert.equal(L.formatRelativeAge(null, now), "");
    assert.equal(L.formatRelativeAge("not-a-date", now), "");

    // Fresh + fetched -> no warning
    const fresh = L.describeFreshness({
      ref: "origin/main",
      sha: "abcdef1234567890",
      generatedAt: "2026-12-26T12:00:00Z",
      commitDate: "2026-12-25T17:00:00Z",
      fetchedAt: "2026-12-26T11:30:00Z",
    }, now);
    assert.equal(fresh.ageLabel, "19h ago");
    assert.equal(fresh.stale, false);
    assert.equal(fresh.unfetched, false);
    assert.equal(fresh.warning, null);
    assert.equal(fresh.badgeText, "19h ago");

    // Older than 24h + fetched -> stale warning
    const stale = L.describeFreshness({
      ref: "origin/main",
      sha: "abcdef1234567890",
      generatedAt: "2026-12-26T12:00:00Z",
      commitDate: "2026-12-23T12:00:00Z",
      fetchedAt: "2026-12-26T11:30:00Z",
    }, now);
    assert.equal(stale.stale, true);
    assert.equal(stale.unfetched, false);
    assert.equal(stale.badgeText, "Stale · 3d ago");
    assert.match(stale.ariaLabel, /stale/);

    // Fresh commit but never fetched -> unfetched warning ("not updated yet")
    const unfetched = L.describeFreshness({
      ref: "origin/main",
      sha: "abcdef1234567890",
      generatedAt: "2026-12-26T12:00:00Z",
      commitDate: "2026-12-26T10:00:00Z",
      fetchedAt: null,
    }, now);
    assert.equal(unfetched.stale, false);
    assert.equal(unfetched.unfetched, true);
    assert.equal(unfetched.fetchedLabel, "not updated yet");
    assert.equal(unfetched.warning, "Not updated yet");
    assert.equal(unfetched.badgeText, "2h old · not updated yet");
    assert.match(unfetched.ariaLabel, /not updated yet/);
    assert.match(unfetched.tooltip, /not updated yet/);

    // Stale + never fetched -> concise warning with "not updated yet"
    const staleUnfetched = L.describeFreshness({
      ref: "origin/main",
      sha: "abcdef1234567890",
      generatedAt: "2026-12-26T12:00:00Z",
      commitDate: "2026-12-23T12:00:00Z",
      fetchedAt: null,
    }, now);
    assert.equal(staleUnfetched.stale, true);
    assert.equal(staleUnfetched.unfetched, true);
    assert.equal(staleUnfetched.warning, "Stale (3d ago) · not updated yet");
    assert.equal(staleUnfetched.badgeText, "3d old · not updated yet");

    // Missing commitDate must NOT fall back to generatedAt ("just now")
    const missingDate = L.describeFreshness({
      ref: "origin/main",
      sha: "abcdef1234567890",
      generatedAt: "2026-12-26T12:00:00Z",
      commitDate: null,
      fetchedAt: "2026-12-26T11:55:00Z",
    }, now);
    assert.equal(missingDate.commitMs, null);
    assert.equal(missingDate.ageLabel, "age unknown");
    assert.doesNotMatch(missingDate.badgeText, /just now/);

    // Review branch: no unfetched warning, still flags stale > 24h
    const reviewFresh = L.describeFreshness({
      ref: "storybook/review-2026-12-26",
      sha: "abcdef1234567890",
      generatedAt: "2026-12-26T12:00:00Z",
      commitDate: "2026-12-26T11:00:00Z",
      fetchedAt: null,
    }, now);
    assert.equal(reviewFresh.isReviewBranch, true);
    assert.equal(reviewFresh.unfetched, false);
    assert.equal(reviewFresh.stale, false);
    assert.equal(reviewFresh.badgeText, "1h ago");
    assert.match(reviewFresh.ariaLabel, /your review copy: edits go here, not the game/);

    const reviewStale = L.describeFreshness({
      ref: "storybook/review-2026-12-20",
      sha: "abcdef1234567890",
      generatedAt: "2026-12-26T12:00:00Z",
      commitDate: "2026-12-20T12:00:00Z",
      fetchedAt: null,
    }, now);
    assert.equal(reviewStale.stale, true);
    assert.equal(reviewStale.unfetched, false);
    assert.equal(reviewStale.badgeText, "Stale · 6d ago");

    // refDisplayLabel & snapshotUrl (plain-word "Game (<branch>)" instead of raw origin/main)
    assert.equal(L.refDisplayLabel("origin/main", "origin/main"), "Game (main)");
    assert.equal(L.refDisplayLabel("origin/develop", "origin/main"), "Game (develop)");
    assert.equal(L.refDisplayLabel("main", "main"), "Game (main)");
    assert.equal(L.refDisplayLabel("storybook/review-2026-12-26", "origin/main"), "Review (2026-12-26)");
    assert.equal(L.refDisplayLabel(undefined, "origin/main"), "");
    assert.equal(L.refDisplayLabel(null, "origin/main"), "");
    assert.equal(L.refDisplayLabel("", "origin/main"), "");
    assert.equal(L.refDisplayLabel("   ", "origin/main"), "");
    assert.equal(L.snapshotUrl("efi", null, "origin/main"), "/api/storybook/efi");
    assert.equal(L.snapshotUrl("efi", "origin/main", "origin/main"), "/api/storybook/efi");
    assert.equal(L.snapshotUrl("efi", "storybook/review-2026-12-26", "origin/main"), "/api/storybook/efi?ref=storybook%2Freview-2026-12-26");
  });

  test("sb-freshness-missing-ref: describeFreshness and refDisplayLabel tolerate missing or empty ref", () => {
    const now = Date.parse("2026-12-26T12:00:00Z");
    const withRef = L.describeFreshness({
      ref: "origin/main",
      sha: "abcdef1234567890",
      generatedAt: "2026-12-26T12:00:00Z",
      commitDate: "2026-12-26T11:00:00Z",
      fetchedAt: "2026-12-26T11:30:00Z",
    }, now);
    assert.equal(withRef.tooltip.split("\n")[0], "origin/main @ abcdef1234567890");

    for (const ref of [undefined, null, "", "   "]) {
      const info = L.describeFreshness({
        ref,
        sha: "abcdef1234567890",
        generatedAt: "2026-12-26T12:00:00Z",
        commitDate: "2026-12-26T11:00:00Z",
        fetchedAt: "2026-12-26T11:30:00Z",
      }, now);
      assert.equal(info.isReviewBranch, false);
      assert.equal(info.tooltip.split("\n")[0], "abcdef12");
      assert.doesNotMatch(info.tooltip, /undefined/);
      assert.doesNotMatch(info.tooltip, /@/);
      assert.equal(L.refDisplayLabel(ref, "origin/main"), "");
    }

    const noSha = L.describeFreshness({
      ref: undefined,
      sha: "",
      generatedAt: "2026-12-26T12:00:00Z",
      commitDate: null,
      fetchedAt: null,
    }, now);
    assert.match(noSha.tooltip, /^Commit: unknown/);
    assert.doesNotMatch(noSha.tooltip, /undefined/);
  });

  test("sb-freshness-ref UX fixes: phone row, persistent ref select while loading, read-only tag, select title", () => {
    const view = readFileSync(new URL("../src/StorybookView.tsx", import.meta.url), "utf8");
    const css = readFileSync(new URL("../src/storybook.css", import.meta.url), "utf8");
    assert.ok(view.includes("lastKnownAvailableRefs"), "caches availableRefs across loading transitions");
    assert.ok(view.includes('data-testid="sb-ref-row"'), "renders phone ref/freshness row under header");
    assert.ok(view.includes('data-testid="sb-ref-select-mobile"'), "phone ref select present");
    assert.ok(view.includes('data-testid="sb-readonly-tag"'), "renders visible review copy tag");
    assert.ok(view.includes("Your review copy: edits go here, not the game"), "editable review copy wording present");
    assert.ok(!view.includes("Read-only review copy"), "review copy is not mislabelled read-only");
    assert.ok(view.includes("title={refSelectTitle}"), "select uses dynamic full-ref title");
    assert.ok(view.includes("title={r}"), "each option carries full ref in title");
    assert.ok(view.includes('data-testid="sb-loading"'), "loading state renders ref-specific message");
    assert.ok(!view.includes("Back to {defaultRef ?? \"default branch\"}"), "uses plain-word game branch fallback");
    assert.match(css, /\.sb-ref-row\s*\{[^}]*display:\s*none/s, "desktop hides phone ref row");
    assert.match(css, /@media\s*\(max-width:\s*600px\)[\s\S]*?\.sb-ref-row\s*\{[^}]*display:\s*flex/s, "phone shows ref row");
  });

  test("sb-freshness-residuals: unique ref-select testids, phone full-width 44px select, wrapping long-ref caption, desktop subbar rules", () => {
    const view = readFileSync(new URL("../src/StorybookView.tsx", import.meta.url), "utf8");
    const css = readFileSync(new URL("../src/storybook.css", import.meta.url), "utf8");
    const exactRefSelectMatches = view.match(/data-testid="sb-ref-select"/g) ?? [];
    assert.equal(exactRefSelectMatches.length, 1, "classic header has the sole data-testid=\"sb-ref-select\"");
    assert.equal((view.match(/data-testid="sb-mock-ref-select"/g) ?? []).length, 1, "final-mock subbar uses distinct sb-mock-ref-select");
    assert.equal((view.match(/data-testid="sb-ref-select-mobile"/g) ?? []).length, 1, "phone row keeps distinct sb-ref-select-mobile");
    assert.ok(view.includes('data-testid="sb-mock-ref-full"'), "final-mock renders full ref caption for long labels on phone");
    assert.ok(view.includes('data-testid="sb-ref-full-mobile"'), "classic phone row renders full ref caption for long labels");
    assert.match(css, /\.sb-ref-row\s+\.sb-ref-select\s*\{[^}]*flex:\s*1\s+1\s+100%[^}]*min-height:\s*44px/s, "classic phone ref select spans full row at 44px");
    assert.match(css, /html\[data-skin="final-mock"\]\s+\.sb-mock-subbar\s+\.sb-mock-ref-select\s*\{[^}]*flex:\s*1\s+1\s+100%[^}]*min-height:\s*44px/s, "mock phone ref select spans full row at 44px with higher specificity than base");
    assert.match(css, /html\[data-skin="final-mock"\]\s+\.shell-v2-station-subbar-slot\s+\.sb-mock-subbar\s*\{[^}]*flex-wrap:\s*wrap;[^}]*overflow:\s*visible;/s, "mock subbar wraps instead of clipping summary at 1920px");
  });
});
