import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { transformSync } from "rolldown/utils";
import { efiAdapter, renderTemplates } from "../server/storybook/adapters/efi.mjs";

const L = await import("../src/storybookLogic.ts");
const R = await import("../src/storybookReview.ts");
const Q = await import("../src/storybookReviewQueue.ts");
const snap = JSON.parse(readFileSync(new URL("./fixtures/storybook/efi-mini.json", import.meta.url), "utf8"));
const idx = L.indexEntities(snap.entities);

test("#18 maps to toolong; #8 code comments are Dev TODOs, not Problems", () => {
  assert.equal(L.findingCategory("#18"), "toolong");
  const mk = (check, entityRef) => ({ check, severity: "info", entityRef, msg: "m", source: null });
  const items = L.buildListItems({ entities: [], findings: [mk("#8", null), mk("#8", { kind: "line", id: "x" }), mk("#18", { kind: "line", id: "y" }), mk("#1", null)] });
  const c = L.scopeCounts(items);
  assert.equal(c.dev, 1); assert.equal(c.toolong, 1);
  // V6 badge fix: an entity #8 STORY-TODO (and #15 no-story) is Coverage, not a Problem
  assert.equal(c.coverage, 1); assert.equal(c.problems, 1);
  assert.equal(L.problemCount(items), 1);
  assert.deepEqual(L.scopeItems(items, "coverage").map((i) => i.check), ["#8"]);
  const i15 = L.buildListItems({ entities: [], findings: [mk("#15", { kind: "item", id: "z" }), mk("#4", null)] });
  assert.deepEqual([L.scopeCounts(i15).coverage, L.problemCount(i15), L.scopeCounts(i15).story], [1, 1, 1]);
  // W4: Problems = broken + story ONLY. #11 (lexical title-vs-task), #7 info, #3 doc drift / #14 orphan / #6 #9 #10 go to Other checks, never the badge.
  const mixed = L.buildListItems({ entities: [], findings: [mk("#1", null), mk("#13", null), mk("#4", null), mk("#11", null), mk("#3", null), mk("#14", { kind: "item", id: "o" }), mk("#6", null), mk("#9", null), mk("#10", null), mk("#8", null), mk("#18", null), mk("#15", { kind: "item", id: "q" })] });
  const mc = L.scopeCounts(mixed);
  assert.deepEqual([mc.problems, mc.story, mc.other, mc.coverage, mc.dev, mc.toolong], [3, 1, 6, 1, 1, 1]);
  assert.equal(L.problemCount(mixed), 3);
  assert.deepEqual(L.scopeItems(mixed, "problems").map((i) => i.check), ["#1", "#13", "#4"]);
  assert.deepEqual(L.scopeItems(mixed, "other").map((i) => i.check), ["#11", "#3", "#14", "#6", "#9", "#10"]);
});

test("rows: story first, full text (never truncated), contracts rendered with real names", () => {
  const rows = R.buildReviewRows(snap.entities, idx, []);
  assert.ok(rows.length > 0);
  const blocks = R.groupRows(rows);
  assert.equal(blocks[0].cls, "story");
  const c = rows.find((r) => r.kind === "contract");
  assert.ok(c && c.title && !/undefined|null/.test(c.title), c?.title);
  assert.equal(c.keyPath, c.entityId);
  const longText = "A".repeat(500);
  const longLine = { id: "long_1", kind: "line", display: "short", aliases: [], source: { path: "data/questlines.json", line: 9 }, links: [], production: null, data: { text: longText, rowClass: "story", speakerKind: "narrator", speakerId: "narrator" } };
  const built = R.buildReviewRows([longLine], L.indexEntities([longLine]), []);
  assert.equal(built.length, 1);
  assert.equal(built[0].text, longText);
  assert.equal(built[0].text.length, 500);
});

test("tooLongReason handles chars, sentences, owner_rewrite and never emits 'too long'", () => {
  assert.equal(R.tooLongReason('too long: text is 98 chars (default toast cap 90): "abc…"'), "98 chars, default toast cap 90");
  assert.equal(R.tooLongReason('too long: text is 4 sentences (pinned budget 3): "One. Two. Three. Four."'), "4 sentences, pinned budget 3");
  assert.equal(R.tooLongReason('too long: owner_rewrite is 5 sentences (pinned budget 3): "One…"'), "rewrite 5 sentences, pinned budget 3");
  assert.equal(R.tooLongReason('too long: owner_rewrite is 110 chars (default button cap 40): "Click…"'), "rewrite 110 chars, default button cap 40");
  assert.notEqual(R.tooLongReason("too long").toLowerCase(), "too long");
  assert.notEqual(R.tooLongReason("").toLowerCase(), "too long");
  const line = snap.entities.find((e) => e.kind === "line");
  const items = L.buildListItems({ entities: [line], findings: [{ check: "#18", severity: "warn", entityRef: { kind: "line", id: line.id }, msg: 'too long: owner_rewrite is 4 sentences (pinned budget 2): "a. b. c. d."', source: null }] });
  const rows = R.buildReviewRows([line], L.indexEntities([line]), items);
  assert.equal(rows[0].tooLong, "rewrite 4 sentences, pinned budget 2");
});

test("search covers text, speaker, key and file; entities found by name", () => {
  const rows = R.buildReviewRows(snap.entities, idx, []);
  const f = (q) => R.filterRows(rows, { ...R.NO_FILTER, query: q });
  const r0 = rows[0];
  assert.ok(f(r0.speaker || r0.keyPath).includes(r0));
  assert.ok(f(r0.file).length > 0);
  assert.equal(f("zzqqxx-nomatch").length, 0);
  assert.ok(R.searchEntities(idx, "doc").some((e) => e.id === "doc"));
});

test("renderTemplates fills every contract type and uses mastery.families display names", async () => {
  const families = { smg: "SMG", assault: "Assault Rifle", marksman: "Marksman Rifle", heavy: "Heavy Rifle", lmg: "LMG", pistol: "Pistol" };
  const ents = [
    { kind: "trader", id: "popper", display: "Popper" }, { kind: "item", id: "scrap", display: "Scrap Metal" }, { kind: "enemy", id: "scav", display: "Scav" }, { kind: "location", id: "harbor", display: "Harbor" },
    ...[["deliver", { item: "scrap", qty_min: 2, qty_max: 5 }], ["kill", { enemy: "scav", qty_min: 3, qty_max: 3 }], ["pack", { enemy: "scav", qty_min: 1, qty_max: 2 }], ["mastery", { family: "smg", qty_min: 1, qty_max: 2 }], ["extract", { location: "harbor", qty_min: 2, qty_max: 4 }]]
      .map(([type, x]) => ({ kind: "contract", id: `c_${type}`, display: `c_${type}`, data: { type, trader: "popper", ...x } })),
    ...["assault", "marksman", "heavy", "lmg", "beam_rifle"].map((family) => ({ kind: "contract", id: `m_${family}`, display: `m_${family}`, data: { type: "mastery", trader: "popper", family } })),
  ];
  const m = renderTemplates(ents, families);
  assert.equal(m.get("c_deliver").title, "Deliver 2–5 × Scrap Metal for Popper");
  assert.equal(m.get("c_kill").title, "Eliminate 3 × Scav for Popper");
  assert.equal(m.get("c_pack").title, "Wipe 1–2 × Scav packs for Popper");
  assert.equal(m.get("c_mastery").title, "SMG practice for Popper");
  assert.equal(m.get("m_assault").title, "Assault Rifle practice for Popper");
  assert.equal(m.get("m_marksman").title, "Marksman Rifle practice for Popper");
  assert.equal(m.get("m_heavy").title, "Heavy Rifle practice for Popper");
  assert.equal(m.get("m_lmg").title, "LMG practice for Popper");
  assert.equal(m.get("m_beam_rifle").title, "Beam rifle practice for Popper");
  assert.equal(m.get("c_extract").title, "Extract from Harbor 2–4 times for Popper");
  // fallback when families map is omitted
  assert.equal(renderTemplates(ents).get("c_mastery").title, "Smg practice for Popper");

  // end-to-end: efiAdapter.load passes data/skills.json mastery.families into rendered contracts
  const files = new Map([
    ["data/traders.json", JSON.stringify({ traders: { popper: { display_name: "Popper" } } })],
    ["data/skills.json", JSON.stringify({ skills: {}, mastery: { families } })],
    ["data/contracts.json", JSON.stringify({ templates: [{ id: "m_smg", trader: "popper", type: "mastery", family: "smg", reward_per_1000_xp: 25 }] })],
  ]);
  const loaded = await efiAdapter.load({ sha: "abcdef12", exists: async () => false, listTree: async () => [], readFile: async (p) => files.get(p) ?? null }, "abcdef12");
  const mc = loaded.entities.find((e) => e.kind === "contract" && e.id === "m_smg");
  assert.equal(mc?.data?.rendered?.title, "SMG practice for Popper");
});

describe("StorybookText behavior: focus consumption & group collapse during search", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-sb-text-"));
  after(() => rmSync(dir, { recursive: true, force: true }));

  const runtime = { inst: null };
  globalThis.__sbTextReact = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c != null && c !== false && c !== true) };
    },
    useState(init) {
      const inst = runtime.inst;
      const i = inst.cursor++;
      if (i >= inst.states.length) inst.states.push(typeof init === "function" ? init() : init);
      const set = (v) => { inst.states[i] = typeof v === "function" ? v(inst.states[i]) : v; };
      return [inst.states[i], set];
    },
    useMemo(fn) { return fn(); },
    useRef(v) {
      const inst = runtime.inst;
      const i = inst.cursor++;
      if (i >= inst.states.length) inst.states.push({ current: v });
      return inst.states[i];
    },
    useEffect(fn, deps) {
      const inst = runtime.inst;
      const i = inst.cursor++;
      const prev = inst.effects[i];
      const same = prev && deps && prev.deps?.length === deps.length && prev.deps.every((d, k) => Object.is(d, deps[k]));
      if (!same) inst.pending.push({ i, fn, deps });
    },
    useSyncExternalStore(_sub, getSnap) {
      return getSnap();
    },
  };

  writeFileSync(
    join(dir, "react.mjs"),
    `export default { createElement: (...a) => globalThis.__sbTextReact.createElement(...a) };
export const useState = (...a) => globalThis.__sbTextReact.useState(...a);
export const useMemo = (...a) => globalThis.__sbTextReact.useMemo(...a);
export const useRef = (...a) => globalThis.__sbTextReact.useRef(...a);
export const useEffect = (...a) => globalThis.__sbTextReact.useEffect(...a);
export const useSyncExternalStore = (...a) => globalThis.__sbTextReact.useSyncExternalStore(...a);`,
  );
  const reviewUrl = pathToFileURL(join(process.cwd(), "src/storybookReview.ts")).href;
  const queueUrl = pathToFileURL(join(process.cwd(), "src/storybookReviewQueue.ts")).href;
  const logicUrl = pathToFileURL(join(process.cwd(), "src/storybookLogic.ts")).href;
  const progressUrl = pathToFileURL(join(process.cwd(), "src/storybookProgressLogic.ts")).href;
  const suggestionsUrl = pathToFileURL(join(process.cwd(), "src/storybookSuggestionsLogic.ts")).href;
  writeFileSync(
    join(dir, "StorybookFocusReview.mjs"),
    `import React from "./react.mjs";
export function StorybookFocusReview(props) {
  return React.createElement("div", { "data-testid": "sb-focus-view", "data-index": props.index, "data-total": props.entries.length });
}`,
  );
  const code = transformSync("StorybookText.tsx", readFileSync(new URL("../src/StorybookText.tsx", import.meta.url), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } })
    .code.replace(/^/, `import React from "./react.mjs";\n`)
    .replace(/from "react"/g, `from "./react.mjs"`)
    .replace(/from "\.\/storybookReview"/g, `from "${reviewUrl}"`)
    .replace(/from "\.\/storybookReviewQueue"/g, `from "${queueUrl}"`)
    .replace(/from "\.\/storybookLogic"/g, `from "${logicUrl}"`)
    .replace(/from "\.\/storybookProgressLogic"/g, `from "${progressUrl}"`)
    .replace(/from "\.\/storybookSuggestionsLogic"/g, `from "${suggestionsUrl}"`)
    .replace(/from "\.\/StorybookFocusReview"/g, `from "./StorybookFocusReview.mjs"`);
  writeFileSync(join(dir, "StorybookText.mjs"), code);

  let mod;
  const loadMod = async () => { if (!mod) mod = await import(pathToFileURL(join(dir, "StorybookText.mjs")).href); return mod; };
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== "object") return out;
    if (pred(node)) out.push(node);
    for (const c of node.children ?? []) findAll(c, pred, out);
    return out;
  };
  // In test stubs, rows have no owner_rewrite/OWNER-OK so pass hasAnyMarks via mock/switch if needed:
  const mount = (Comp) => {
    const inst = { states: [], effects: [], pending: [], cursor: 0 };
    const render = (props) => {
      inst.cursor = 0;
      inst.pending = [];
      runtime.inst = inst;
      let tree;
      try { tree = Comp(props); } finally { runtime.inst = null; }
      for (const eff of inst.pending) {
        if (typeof inst.effects[eff.i]?.cleanup === "function") inst.effects[eff.i].cleanup();
        inst.effects[eff.i] = { deps: eff.deps, cleanup: eff.fn() };
      }
      return tree;
    };
    return { render };
  };

  test("focus calls onFocusConsumed once; subsequent Refresh (new rows ref) with focus=null preserves search", async () => {
    const { StorybookText } = await loadMod();
    const rows = R.buildReviewRows(snap.entities, idx, []);
    const target = rows[0];
    let consumed = 0;
    let focus = { id: target.id, n: 1 };
    const onFocusConsumed = () => { consumed++; focus = null; };
    const m = mount(StorybookText);
    const props = (rs) => ({ rows: rs, idx, focus, onFocusConsumed, renderChip: (e, label) => label ?? e.display });

    m.render(props(rows));
    assert.equal(consumed, 1, "onFocusConsumed called once when focus consumed");
    assert.equal(focus, null, "parent cleared textFocus");

    // User types a search query; then Refresh supplies a new rows array while focus is null.
    const tree1 = m.render(props(rows));
    const search = findAll(tree1, (n) => n.props?.["data-testid"] === "sb-text-search")[0];
    search.props.onChange({ target: { value: "casings" } });
    const tree2 = m.render(props([...rows]));
    const searchAfterRefresh = findAll(tree2, (n) => n.props?.["data-testid"] === "sb-text-search")[0];
    assert.equal(searchAfterRefresh.props.value, "casings", "Refresh with cleared focus must not wipe search");
    assert.equal(consumed, 1, "onFocusConsumed not called again");

    // StorybookView wires onFocusConsumed to clear textFocus.
    const viewSrc = readFileSync(new URL("../src/StorybookView.tsx", import.meta.url), "utf8");
    assert.match(viewSrc, /clearTextFocus\s*=\s*useCallback\(\(\)\s*=>\s*setTextFocus\(null\),\s*\[\]\)/);
    assert.match(viewSrc, /<StorybookText[^>]*focus=\{textFocus\}[^>]*onFocusConsumed=\{clearTextFocus\}/);
  });

  test("V5 Quests 'Review row →' and V4 sheets '→ Review' open the V3 Review row via openReviewRow (setTextFocus + tab review)", () => {
    const viewSrc = readFileSync(new URL("../src/StorybookView.tsx", import.meta.url), "utf8");
    assert.match(viewSrc, /const openReviewRow = useCallback\(\(e: SbEntity\) => \{[\s\S]*?setTextFocus\(\{ id: entityKey\(e\.kind, e\.id\), n: Date\.now\(\) \}\);[\s\S]*?(?:setTab\("review"\)|pushNav\(\{ tab: "review")/);
    assert.match(viewSrc, /<QuestsTab[^>]*onGo=\{goTo\}[^>]*openLine=\{openReviewRow\}/);
    assert.match(viewSrc, /<Locations[^>]*onReview=\{openReviewRow\}/);
    assert.match(viewSrc, /<Characters[^>]*onReview=\{openReviewRow\}/);
    assert.match(viewSrc, /<StorybookItems[^>]*onReview=\{openReviewRow\}/);
    // goTo for a line entity also focuses the V3 Review row
    assert.match(viewSrc, /if \(nav\.tab === "review"\) \{[\s\S]*?setTextFocus\(\{ id: entityKey\(e\.kind, e\.id\), n: Date\.now\(\) \}\);[\s\S]*?(?:setTab\("review"\)|pushNav\(\{ tab: "review")/);
  });

  test("V1.1 polish: system:<screen> speakers display title-cased in entityCard, characterViews, and Review group headers", () => {
    const armoryLine = {
      id: "sys_armory_1", kind: "line", display: "Armory toast", aliases: [], source: { path: "scenes/armory/armory.gd", line: 10 },
      links: [], production: null, data: { text: "Weapon equipped.", rowClass: "ui", speakerKind: "system", speakerId: "armory", speaker: "armory", group: "armory" },
    };
    const hudLine = {
      id: "sys_hud_1", kind: "line", display: "HUD toast", aliases: [], source: { path: "scenes/raid_hud/hud.gd", line: 20 },
      links: [], production: null, data: { text: "Low ammo.", rowClass: "ui", speakerKind: "system", speakerId: "raid_hud" },
    };
    const localIdx = L.indexEntities([armoryLine, hudLine]);
    assert.equal(L.entityCard(armoryLine, localIdx).speaker, "Armory");
    assert.equal(L.entityCard(hudLine, localIdx).speaker, "Raid Hud");
    const chars = L.characterViews(localIdx);
    assert.equal(chars.find((c) => c.id === "system:armory")?.speaker, "Armory");
    assert.equal(chars.find((c) => c.id === "system:raid_hud")?.speaker, "Raid Hud");
    const built = R.buildReviewRows([armoryLine, hudLine], localIdx, []);
    assert.equal(built[0].speaker, "Armory");
    assert.equal(built[0].group, "Armory");
    assert.equal(built[1].speaker, "Raid Hud");
    assert.equal(built[1].group, "Raid Hud");
    const blocks = R.groupRows(built);
    assert.deepEqual(blocks[0].groups.map((g) => g.label), ["Armory", "Raid Hud"]);
  });

  test("group headers can be collapsed and re-expanded while searching or filtering (user toggle wins)", async () => {
    const { StorybookText } = await loadMod();
    const rows = R.buildReviewRows(snap.entities, idx, []);
    const m = mount(StorybookText);
    const props = { rows, idx, focus: null, renderChip: (e, label) => label ?? e.display };

    // Activate search so searching === true (groups default open).
    let tree = m.render(props);
    const search = findAll(tree, (n) => n.props?.["data-testid"] === "sb-text-search")[0];
    search.props.onChange({ target: { value: "popper" } });
    tree = m.render(props);

    const heads = findAll(tree, (n) => n.type === "button" && n.props?.className === "sb-tgroup-head");
    assert.ok(heads.length > 0, "matching groups rendered");
    assert.equal(heads[0].props["aria-expanded"], true, "group defaults open while searching");

    // Click the first group header to collapse it while searching is still active.
    heads[0].props.onClick();
    tree = m.render(props);
    const headsAfterCollapse = findAll(tree, (n) => n.type === "button" && n.props?.className === "sb-tgroup-head");
    assert.equal(headsAfterCollapse[0].props["aria-expanded"], false, "explicit collapse wins during search");

    // Click again to re-expand.
    headsAfterCollapse[0].props.onClick();
    tree = m.render(props);
    const headsAfterReopen = findAll(tree, (n) => n.type === "button" && n.props?.className === "sb-tgroup-head");
    assert.equal(headsAfterReopen[0].props["aria-expanded"], true, "explicit re-expand works during search");
  });

  test("W3 rider 4: search-aware chip counts, exact entity ranking, speaker filter, title-before-story, compact row", async () => {
    const { StorybookText } = await loadMod();
    // Exact entity ranking: Doc (display "Doc") ranks ahead of Saint (id "doc") and Documents
    const ents = [
      { id: "documents", kind: "item", display: "Documents", aliases: [], source: { path: "i.json", line: 1 }, links: [], production: null, data: {} },
      { id: "doc", kind: "squad", display: "Saint", aliases: ["doc"], source: { path: "s.json", line: 1 }, links: [], production: null, data: {} },
      { id: "doc", kind: "trader", display: "Doc", aliases: [], source: { path: "t.json", line: 1 }, links: [], production: null, data: {} },
      { id: "boss_dockmaster", kind: "enemy", display: "The Dockmaster", aliases: [], source: { path: "e.json", line: 1 }, links: [], production: null, data: {} },
    ];
    const localIdx = L.indexEntities(ents);
    const ranked = R.searchEntities(localIdx, "Doc");
    assert.deepEqual(ranked.map((e) => `${e.kind}:${e.id}`), ["trader:doc", "squad:doc", "item:documents", "enemy:boss_dockmaster"]);

    // Build rows with Doc story + title (story first in input), Saint line, and a UI line mentioning Doc
    const rawLines = [
      { id: "l_story", kind: "line", display: "s", aliases: [], source: { path: "data/questlines.json", line: 10 }, links: [{ rel: "spoken_by", kind: "trader", id: "doc" }], production: null, data: { text: "Doc story text.", rowClass: "story", speakerKind: "trader", speakerId: "doc", origin: "csv", data_path: '["questlines", "doc", "steps", 0, "story"]', status: "DRAFT" } },
      { id: "l_title", kind: "line", display: "t", aliases: [], source: { path: "data/questlines.json", line: 10 }, links: [{ rel: "spoken_by", kind: "trader", id: "doc" }], production: null, data: { text: "Boiled Rags", rowClass: "story", speakerKind: "trader", speakerId: "doc", origin: "csv", data_path: '["questlines", "doc", "steps", 0, "title"]', status: "DRAFT" } },
      { id: "l_saint", kind: "line", display: "st", aliases: [], source: { path: "data/squad.json", line: 5 }, links: [{ rel: "spoken_by", kind: "squad", id: "doc" }], production: null, data: { text: "Saint checks the doc.", rowClass: "story", speakerKind: "squad", speakerId: "doc", status: "DRAFT" } },
      { id: "l_ui", kind: "line", display: "u", aliases: [], source: { path: "scenes/ui.gd", line: 1 }, links: [], production: null, data: { text: "Open Documents", rowClass: "ui", speakerKind: "system", speakerId: "hud", group: "hud" } },
    ];
    const rows = R.buildReviewRows([...ents, ...rawLines], localIdx, []);

    // orderStepTitlesFirst puts title before story, and groupRows ranks exact speaker "Doc" first on query "Doc"
    const docBlocks = R.groupRows(R.filterRows(rows, { ...R.NO_FILTER, query: "Doc" }), "Doc");
    assert.equal(docBlocks[0].groups[0].label, "Doc");
    assert.deepEqual(docBlocks[0].groups[0].rows.map((r) => r.entityId), ["l_title", "l_story"]);

    // Component: chip counts reflect search; clicking Doc entity chip filters strictly to trader:doc; speaker chip not repeated inside Doc group
    const m = mount(StorybookText);
    const props = { rows, idx: localIdx, focus: null, renderChip: (e, label) => ({ type: "chip", props: { id: `${e.kind}:${e.id}` }, children: [label ?? e.display] }) };
    let tree = m.render(props);
    findAll(tree, (n) => n.props?.["data-testid"] === "sb-mode-list")[0].props.onClick();
    tree = m.render(props);
    const search = findAll(tree, (n) => n.props?.["data-testid"] === "sb-text-search")[0];
    search.props.onChange({ target: { value: "Saint" } });
    tree = m.render(props);
    const storyChip = findAll(tree, (n) => n.props?.["data-testid"] === "sb-text-class-story")[0];
    const storyCount = findAll(storyChip, (n) => n.props?.className === "sb-count")[0];
    assert.equal(storyCount.children[0], 1, "Story chip count reflects search (1, not 3)");

    // Search "Doc" -> click Doc entity filter chip -> only Doc's 2 rows remain (no Saint, no Documents)
    search.props.onChange({ target: { value: "Doc" } });
    tree = m.render(props);
    const docBtn = findAll(tree, (n) => n.props?.["data-testid"] === "sb-ent-filter-trader-doc")[0];
    assert.ok(docBtn, "Doc entity chip is a speaker filter button");
    docBtn.props.onClick();
    tree = m.render(props);
    const renderedRows = findAll(tree, (n) => typeof n.type === "function").map((n) => n.type(n.props));
    assert.equal(renderedRows.length, 2, "only Doc rows shown after clicking Doc chip");
    assert.deepEqual(renderedRows.map((r) => r.props["data-sb-row"]), ["line\u0000l_title", "line\u0000l_story"]);
    // Speaker chip is omitted inside its own speaker group
    const chipsInRows = renderedRows.flatMap((r) => findAll(r, (n) => n.type === "chip"));
    assert.equal(chipsInRows.length, 0, "speaker chip not repeated inside Doc group");
  });

  test("V7 friction 2 & 6: Contracts chip count follows active search/filter and contracts render under Contracts heading", async () => {
    const { StorybookText } = await loadMod();
    const ents = [
      { id: "doc", kind: "trader", display: "Doc", aliases: [], source: { path: "t.json", line: 1 }, links: [], production: null, data: {} },
      { id: "popper", kind: "trader", display: "Popper", aliases: [], source: { path: "t.json", line: 2 }, links: [], production: null, data: {} },
      { id: "c_doc_1", kind: "contract", display: "c_doc_1", aliases: [], source: { path: "data/contracts.json", line: 1 }, links: [], production: null, data: { trader: "doc", type: "kill", rendered: { title: "Eliminate 5 Scavs for Doc", detail: "Kill 5." } } },
      { id: "c_pop_1", kind: "contract", display: "c_pop_1", aliases: [], source: { path: "data/contracts.json", line: 2 }, links: [], production: null, data: { trader: "popper", type: "deliver", rendered: { title: "Deliver 10 Scrap for Popper", detail: "Bring 10." } } },
      { id: "c_pop_2", kind: "contract", display: "c_pop_2", aliases: [], source: { path: "data/contracts.json", line: 3 }, links: [], production: null, data: { trader: "popper", type: "extract", rendered: { title: "Extract from Harbor for Popper", detail: "Extract." } } },
    ];
    const localIdx = L.indexEntities(ents);
    const rows = R.buildReviewRows(ents, localIdx, []);
    const blocks = R.groupRows(rows);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].cls, "contracts");
    assert.equal(blocks[0].label, "Contracts");
    assert.equal(blocks[0].n, 3);

    const m = mount(StorybookText);
    const props = { rows, idx: localIdx, focus: null, renderChip: (e, label) => label ?? e.display };
    let tree = m.render(props);
    findAll(tree, (n) => n.props?.["data-testid"] === "sb-mode-list")[0].props.onClick();
    tree = m.render(props);
    assert.equal(findAll(tree, (n) => n.props?.["data-testid"] === "sb-text-class-contracts").length, 0, "no duplicate class chip for contracts");
    const chipCount = (t) => {
      const btn = findAll(t, (n) => n.props?.["data-testid"] === "sb-text-contracts")[0];
      return btn ? findAll(btn, (n) => n.props?.className === "sb-count")[0]?.children[0] : null;
    };
    assert.equal(chipCount(tree), 3, "unfiltered shows all 3 contracts");

    const search = findAll(tree, (n) => n.props?.["data-testid"] === "sb-text-search")[0];
    search.props.onChange({ target: { value: "Doc" } });
    tree = m.render(props);
    assert.equal(chipCount(tree), 1, "Contracts chip count follows active search (1, not 3)");
    const contractBlock = findAll(tree, (n) => n.props?.["data-testid"] === "sb-text-block-contracts")[0];
    assert.ok(contractBlock, "contracts rendered in sb-text-block-contracts");
  });

  test("V7 friction 5: My marks stays outside the phone Filters toggle, and needs-you compacts to a badge on <=600px", async () => {
    const { StorybookText } = await loadMod();
    const rows = R.buildReviewRows(snap.entities, idx, []);
    const m = mount(StorybookText);
    const tree = m.render({ rows, idx, focus: null, mineTest: () => false, renderChip: (e, label) => label ?? e.display });
    const more = findAll(tree, (n) => n.props?.["data-testid"] === "sb-text-filter-more")[0];
    assert.equal(findAll(more, (n) => n.props?.["data-testid"] === "sb-text-mine").length, 0, "My marks must NOT be inside sb-text-filter-more");
    assert.equal(findAll(tree, (n) => n.props?.["data-testid"] === "sb-text-mine").length, 1, "My marks rendered outside Filters toggle");
    const css = readFileSync(new URL("../src/storybook.css", import.meta.url), "utf8");
    assert.match(css, /\.sb-needs-txt\s*\{\s*display:\s*none;\s*\}/, "needs-you text hidden on <=600px");
    assert.doesNotMatch(css, /\.sb-head:has\(\.sb-needs\)/, "needs-you no longer forces a second header row on phone");
  });

  test("V7 rn-e56176218a8a m4: Contracts chip count follows the active class filter too", async () => {
    const { StorybookText } = await loadMod();
    const ents = [
      { id: "c_doc_1", kind: "contract", display: "c_doc_1", aliases: [], source: { path: "data/contracts.json", line: 1 }, links: [], production: null, data: { trader: "doc", type: "kill", rendered: { title: "Eliminate 5 Scavs for Doc", detail: "Kill 5." } } },
      { id: "c_doc_2", kind: "contract", display: "c_doc_2", aliases: [], source: { path: "data/contracts.json", line: 2 }, links: [], production: null, data: { trader: "doc", type: "deliver", rendered: { title: "Deliver 10 Scrap for Doc", detail: "Bring 10." } } },
      { id: "story_1", kind: "line", display: "s", aliases: [], source: { path: "data/questlines.json", line: 9 }, links: [], production: null, data: { text: "Bring thirty casings.", rowClass: "story", speakerKind: "narrator", speakerId: "narrator" } },
    ];
    const localIdx = L.indexEntities(ents);
    const rows = R.buildReviewRows(ents, localIdx, []);
    const m = mount(StorybookText);
    const props = { rows, idx: localIdx, focus: null, renderChip: (e, label) => label ?? e.display };
    let tree = m.render(props);
    const byId = (t, id) => findAll(t, (n) => n.props?.["data-testid"] === id)[0];
    byId(tree, "sb-mode-list").props.onClick();
    tree = m.render(props);
    const chipCount = (t) => { const btn = byId(t, "sb-text-contracts"); return btn ? findAll(btn, (n) => n.props?.className === "sb-count")[0]?.children[0] : null; };
    assert.equal(chipCount(tree), 2);
    byId(tree, "sb-text-class-story").props.onClick();
    tree = m.render(props);
    assert.equal(byId(tree, "sb-text-class-story").props["aria-pressed"], true);
    assert.equal(byId(tree, "sb-text-contracts"), undefined, "with only Story lines shown, no contract matches: the chip hides (count 0), like the other counts");
  });

  test("V13a review fixes: Flagged ANDs with Contracts/Story, Adopt label distinguishes line vs contract, Dismiss shows inline Undo strip", async () => {
    const { StorybookText } = await loadMod();
    const ents = [
      { id: "c_doc_1", kind: "contract", display: "c_doc_1", aliases: [], source: { path: "data/contracts.json", line: 1 }, links: [], production: null, data: { trader: "doc", type: "kill", rendered: { title: "Eliminate 5 Scavs for Doc", detail: "Kill 5." } } },
      { id: "c_doc_2", kind: "contract", display: "c_doc_2", aliases: [], source: { path: "data/contracts.json", line: 2 }, links: [], production: null, data: { trader: "doc", type: "deliver", rendered: { title: "Deliver 10 Scrap for Doc", detail: "Bring 10." } } },
      { id: "story_1", kind: "line", display: "s1", aliases: [], source: { path: "data/questlines.json", line: 9 }, links: [], production: null, data: { text: "Bring thirty casings.", rowClass: "story", speakerKind: "narrator", speakerId: "narrator", status: "DRAFT" } },
      { id: "story_2", kind: "line", display: "s2", aliases: [], source: { path: "data/questlines.json", line: 10 }, links: [], production: null, data: { text: "Quiet dock.", rowClass: "story", speakerKind: "narrator", speakerId: "narrator", status: "DRAFT" } },
    ];
    const localIdx = L.indexEntities(ents);
    const rows = R.buildReviewRows(ents, localIdx, []);
    const c1Row = rows.find((r) => r.entityId === "c_doc_1");
    const s1Row = rows.find((r) => r.entityId === "story_1");
    const c1Match = {
      key: "k-c1",
      rowId: c1Row.id,
      suggestion: { target: { file: "scripts/ContractSystem.gd", data_path: "", where_seen: "contract_title", line: "99", seen: "Eliminate %d" }, contract: "c_doc_1", severity: "high", tags: ["lore"], note: "Doc should not post Scav bounties." },
    };
    const s1Match = {
      key: "k-s1",
      rowId: s1Row.id,
      suggestion: { target: { file: "data/questlines.json", data_path: "", where_seen: "quests", line: "9", seen: "Bring thirty casings." }, severity: "med", tags: ["voice"], note: "Too flat for narrator." },
    };
    const suggestions = {
      exists: true,
      judge: "gemini-4-neon",
      efiSha: "abcdef12",
      createdAt: "2026-11-29T21:00:00Z",
      byRowId: new Map([[c1Row.id, c1Match], [s1Row.id, s1Match]]),
      openCount: 2,
      staleCount: 0,
      resolvedCount: 0,
      dismissedCount: 0,
    };
    const dismissed = [];
    const undone = [];
    const props = {
      rows,
      idx: localIdx,
      focus: null,
      suggestions,
      onAdoptSuggestion: async () => true,
      onDismissSuggestion: async (matched) => { dismissed.push(matched.key); return true; },
      onUndoDismissSuggestion: async (matched) => { undone.push(matched.key); return true; },
      renderChip: (e, label) => label ?? e.display,
    };

    const m = mount(StorybookText);
    const byId = (t, id) => findAll(t, (n) => n.props?.["data-testid"] === id)[0];
    const chipCount = (t, id) => { const btn = byId(t, id); return btn ? findAll(btn, (n) => n.props?.className === "sb-count")[0]?.children[0] : null; };
    const textOf = (node) => (typeof node === "string" || typeof node === "number" ? String(node) : (node?.children ?? []).map(textOf).join(""));

    // Before Flagged: Contracts shows 2 (all contracts).
    let tree = m.render(props);
    byId(tree, "sb-mode-list").props.onClick();
    tree = m.render(props);
    assert.equal(chipCount(tree, "sb-text-contracts"), 2);

    // Turn Flagged on: Contracts counts only flagged contracts (1, not 2), Story counts 1.
    byId(tree, "sb-text-flagged").props.onClick();
    tree = m.render(props);
    assert.equal(byId(tree, "sb-text-flagged").props["aria-pressed"], true);
    assert.equal(chipCount(tree, "sb-text-contracts"), 1, "Contracts chip counts only flagged contracts when Flagged is on");
    assert.equal(chipCount(tree, "sb-text-class-story"), 1);

    // Tapping Contracts keeps Flagged on and filters to only flagged contracts.
    byId(tree, "sb-text-contracts").props.onClick();
    tree = m.render(props);
    assert.equal(byId(tree, "sb-text-flagged").props["aria-pressed"], true, "Flagged stays on when Contracts is tapped");
    assert.equal(byId(tree, "sb-text-contracts").props["aria-pressed"], true);
    const contractRowNodes = findAll(tree, (n) => typeof n.type === "function" && n.props?.r?.id);
    assert.deepEqual(contractRowNodes.map((n) => n.props.r.id), [c1Row.id]);
    const renderedContractRow = contractRowNodes[0].type(contractRowNodes[0].props);
    assert.equal(textOf(byId(renderedContractRow, "sb-flag-adopt")), "Adopt as Note", "contract row keeps 'Adopt as Note'");

    // Toggle Contracts off and Story on: Flagged stays on and shows only the flagged story row with 'Adopt as Redo note'.
    byId(tree, "sb-text-contracts").props.onClick();
    tree = m.render(props);
    byId(tree, "sb-text-class-story").props.onClick();
    tree = m.render(props);
    assert.equal(byId(tree, "sb-text-flagged").props["aria-pressed"], true);
    const storyRowNodes = findAll(tree, (n) => typeof n.type === "function" && n.props?.r?.id);
    assert.deepEqual(storyRowNodes.map((n) => n.props.r.id), [s1Row.id]);
    const renderedStoryRow = storyRowNodes[0].type(storyRowNodes[0].props);
    assert.equal(textOf(byId(renderedStoryRow, "sb-flag-adopt")), "Adopt as Redo note", "line row reads 'Adopt as Redo note'");

    // Dismissing shows the inline 'Dismissed · Undo' strip; clicking Undo calls onUndoDismissSuggestion and clears it.
    await byId(renderedStoryRow, "sb-flag-dismiss").props.onClick();
    tree = m.render(props);
    assert.deepEqual(dismissed, ["k-s1"]);
    const undoStrip = byId(tree, "sb-flag-undo");
    assert.ok(undoStrip, "inline Dismissed · Undo strip appears after dismiss");
    assert.match(textOf(undoStrip), /Dismissed.*Undo/);
    await byId(tree, "sb-flag-undo-btn").props.onClick();
    tree = m.render(props);
    assert.deepEqual(undone, ["k-s1"]);
    assert.equal(byId(tree, "sb-flag-undo"), undefined, "Undo strip clears after undo succeeds");
  });

  test("sb-review-speed: hidden search matches banner, mode switch, auto-advance toggle, and next-not-checked opens closed groups", async () => {
    const { StorybookText } = await loadMod();
    const mkLine = (id, cls, text, unreviewed = true, group = cls) => ({
      id, kind: "line", display: id, aliases: [], source: { path: `data/${cls}.json`, line: 1 },
      links: [], production: null,
      data: { origin: "csv", file: `data/${cls}.json`, text, rowClass: cls, speakerKind: "system", speakerId: group, group, status: unreviewed ? "DRAFT" : "OWNER-OK" },
    });
    const ents = [
      mkLine("s1", "story", "Harbor patrol log", false, "alpha"),
      mkLine("u1", "ui", "Harbor dock button", true, "beta"),
      mkLine("f1", "flavor", "Harbor mist note", true, "gamma"),
    ];
    const localIdx = L.indexEntities(ents);
    const rows = R.buildReviewRows(ents, localIdx, []);
    const m = mount(StorybookText);
    const props = { rows, idx: localIdx, focus: null, renderChip: (e, label) => label ?? e.display };
    const byId = (t, id) => findAll(t, (n) => n.props?.["data-testid"] === id)[0];
    const textOf = (node) => (typeof node === "string" || typeof node === "number" ? String(node) : (node?.children ?? []).map(textOf).join(""));

    // Filter to Story only, search "harbor" -> Flavor and UI matches are hidden!
    let tree = m.render(props);
    assert.ok(byId(tree, "sb-keyhint"), "visible key hint rendered in list mode");
    assert.ok(byId(tree, "sb-next-unreviewed"), "Next not checked button rendered");
    assert.ok(byId(tree, "sb-auto-advance"), "Move on after OK checkbox rendered");

    byId(tree, "sb-text-class-story").props.onClick();
    tree = m.render(props);
    byId(tree, "sb-text-search").props.onChange({ target: { value: "harbor" } });
    tree = m.render(props);

    const banner = byId(tree, "sb-hidden-matches");
    assert.ok(banner, "hidden matches banner appears when class filter hides search hits");
    assert.match(textOf(banner), /2 more matches hidden/);
    const showBtn = byId(tree, "sb-show-hidden-matches");
    assert.match(textOf(showBtn), /Show all 3/);

    // Clicking "Show all 3" clears class filter and reveals all 3 matches
    showBtn.props.onClick();
    tree = m.render(props);
    assert.equal(byId(tree, "sb-hidden-matches"), undefined, "banner clears after showing hidden matches");
    assert.match(textOf(byId(tree, "sb-text-n")), /3 lines/);

    // Clear search so ui/flavor groups default closed; clicking Next not checked opens the group with u1/f1
    byId(tree, "sb-text-search").props.onChange({ target: { value: "" } });
    tree = m.render(props);
    const groupsBefore = findAll(tree, (n) => n.type === "button" && n.props?.className === "sb-tgroup-head");
    const closedCountBefore = groupsBefore.filter((g) => g.props["aria-expanded"] === false).length;
    assert.equal(closedCountBefore, 2, "flavor and ui groups start collapsed");
    byId(tree, "sb-next-unreviewed").props.onClick();
    tree = m.render(props);
    const groupsAfter = findAll(tree, (n) => n.type === "button" && n.props?.className === "sb-tgroup-head");
    const closedCountAfter = groupsAfter.filter((g) => g.props["aria-expanded"] === false).length;
    assert.equal(closedCountAfter, 1, "Next not checked auto-opens the closed group containing the unchecked row");

    // Switch to One at a time mode
    byId(tree, "sb-mode-focus").props.onClick();
    tree = m.render(props);
    const focusNode = findAll(tree, (n) => typeof n.type === "function" && n.type.name === "StorybookFocusReview")[0];
    assert.ok(focusNode, "One at a time view renders");
    assert.equal(focusNode.props.entries.length, 3);
  });
});

describe("sb-review-speed pure helpers", () => {
  test("flattenReviewBlocks & findNextUncheckedEntry cross groups and wrap around", () => {
    const mk = (id, cls, group, unreviewed) => ({
      id, kind: "line", entityId: id, cls, group, groupId: `${cls}\u0000${group}`,
      speaker: "", speakerRef: null, text: id, title: null, file: "a.json", keyPath: id, line: 1,
      status: unreviewed ? "DRAFT" : "OWNER-OK", unreviewed, placeholder: false, tooLong: null, haystack: id,
    });
    const blocks = R.groupRows([mk("a", "story", "g1", false), mk("b", "story", "g1", false), mk("c", "ui", "g2", true), mk("d", "ui", "g2", true)]);
    const flat = R.flattenReviewBlocks(blocks);
    assert.deepEqual(flat.map((e) => e.row.id), ["a", "b", "c", "d"]);
    assert.equal(R.findNextUncheckedEntry(flat, "a")?.row.id, "c");
    assert.equal(R.findNextUncheckedEntry(flat, "c")?.row.id, "d");
    assert.equal(R.findNextUncheckedEntry(flat, "d")?.row.id, "c", "wraps around to first unchecked row");
    assert.equal(R.findNextUncheckedEntry(flat.slice(0, 2), "a"), null, "returns -1/null when all checked");
  });

  test("countHiddenSearchMatches reports exact hidden count and class breakdown", () => {
    const mk = (id, cls, text, kind = "line") => ({
      id, kind, entityId: id, cls, group: cls, groupId: cls,
      speaker: "", speakerRef: null, text, title: null, file: "a.json", keyPath: id, line: 1,
      status: "DRAFT", unreviewed: true, placeholder: false, tooLong: null, haystack: text.toLowerCase(),
    });
    const rows = [
      mk("s1", "story", "signal flare"),
      mk("f1", "flavor", "signal smoke"),
      mk("u1", "ui", "signal lost"),
      mk("u2", "ui", "signal back"),
      mk("c1", "contracts", "signal run", "contract"),
    ];
    const hidden = R.countHiddenSearchMatches(rows, {
      query: "signal", speakerKey: null, classes: new Set(["story"]), onlyContracts: false, tooLong: false, unreviewed: false, mine: false,
    });
    assert.equal(hidden.hidden, 4);
    assert.deepEqual(hidden.byClass, { story: 0, flavor: 1, contracts: 1, ui: 2 });
    assert.equal(hidden.hiddenByContractsOnly, false);

    // No query -> never shows hidden banner
    const empty = R.countHiddenSearchMatches(rows, {
      query: "", speakerKey: null, classes: new Set(["story"]), onlyContracts: false, tooLong: false, unreviewed: false, mine: false,
    });
    assert.equal(empty.hidden, 0);

    // Contracts-only filter hiding non-contract search matches
    const con = R.countHiddenSearchMatches(rows, {
      query: "signal", speakerKey: null, classes: new Set(), onlyContracts: true, tooLong: false, unreviewed: false, mine: false,
    });
    assert.equal(con.hidden, 4);
    assert.equal(con.hiddenByContractsOnly, true);
  });

  test("computeVirtualWindow keeps DOM small for 4,000 rows with accurate spacer heights", () => {
    const count = 4000;
    const h = () => 96;
    const top = R.computeVirtualWindow({ count, getHeight: h, localScrollTop: 0, viewportHeight: 900, overscanPx: 480, gapPx: 4 });
    assert.equal(top.start, 0);
    assert.ok(top.end < 25, `expected < 25 mounted rows at top, got ${top.end}`);
    assert.equal(top.topPad, 0);
    assert.ok(top.bottomPad > 380_000, "bottom spacer preserves total scroll height");
    assert.equal(top.totalHeight, count * 96 + (count - 1) * 4);

    // Middle of 4,000 rows: row 2000 starts at 2000 * 100 = 200,000
    const mid = R.computeVirtualWindow({ count, getHeight: h, localScrollTop: 200_000, viewportHeight: 900, overscanPx: 480, gapPx: 4 });
    assert.ok(mid.start >= 1990 && mid.start <= 1998, `mid start=${mid.start}`);
    assert.ok(mid.end - mid.start < 30, `only viewport+overscan mounted (${mid.end - mid.start})`);
    assert.ok(mid.topPad > 195_000 && mid.bottomPad > 195_000);
    assert.equal(R.estimateRowOffset(count, 2000, h, 4), 200_000);
  });

  test("autoAdvance and reviewMode preferences round-trip safely", () => {
    const map = new Map();
    const store = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
    assert.equal(R.readAutoAdvance(store), true, "default auto-advance is ON");
    R.writeAutoAdvance(false, store);
    assert.equal(R.readAutoAdvance(store), false);
    R.writeAutoAdvance(true, store);
    assert.equal(R.readAutoAdvance(store), true);
    assert.equal(R.readSavedReviewMode(store), null);
    assert.equal(R.readReviewMode(store), "focus", "default is One at a time when nothing is marked yet");
    assert.equal(R.readReviewMode(store, { hasAnyMarks: true }), "list", "list when marks exist and no preference saved");
    R.writeReviewMode("focus", store);
    assert.equal(R.readReviewMode(store, { hasAnyMarks: true }), "focus", "saved choice overrides default");
    R.writeReviewMode("list", store);
    assert.equal(R.readReviewMode(store, { hasAnyMarks: false }), "list", "saved choice overrides default");
  });
});

describe("sb-review-flow: planning docs, locations, counts, and mark queue", () => {
  test("isPlanningDocPath excludes docs/ except docs/review/", () => {
    assert.equal(R.isPlanningDocPath("docs/PLAN_MAP_VIBES.md"), true);
    assert.equal(R.isPlanningDocPath("./docs/CONTENT_BREADTH_SPEC.md"), true);
    assert.equal(R.isPlanningDocPath("DOCS\\narrative\\BIBLE.md"), true);
    assert.equal(R.isPlanningDocPath("docs/review/text_review.csv"), false);
    assert.equal(R.isPlanningDocPath("docs/review/TEXT_REVIEW.md"), false);
    assert.equal(R.isPlanningDocPath("data/questlines.json"), false);
    assert.equal(R.isPlanningDocPath("scenes/raids/raids_view.gd"), false);
    assert.equal(R.isPlanningDocPath(""), false);
  });

  test("buildReviewRows excludes planning docs and flags markable accurately", () => {
    const ents = [
      { id: "doc_vibe", kind: "lore", display: "Vibe", aliases: [], source: { path: "docs/PLAN_MAP_VIBES.md", line: 3 }, links: [], production: null, data: { lore_kind: "map_vibe", text: "planning doc" } },
      { id: "doc_look", kind: "lore", display: "Look", aliases: [], source: { path: "docs/CONTENT_BREADTH_SPEC.md", line: 8 }, links: [], production: null, data: { lore_kind: "enemy_look", text: "planning spec" } },
      { id: "rev_pack", kind: "line", display: "Pack", aliases: [], source: { path: "docs/review/text_review.csv", line: 2 }, links: [], production: null, data: { origin: "csv", file: "docs/review/text_review.csv", data_path: '["x"]', text: "kept", rowClass: "story", status: "DRAFT" } },
      { id: "noncsv", kind: "line", display: "Raid", aliases: [], source: { path: "scenes/raid_story.gd", line: 10 }, links: [], production: null, data: { origin: "raid_story", file: "scenes/raid_story.gd", text: "read only", rowClass: "story", status: "DRAFT" } },
      { id: "game_ok", kind: "line", display: "Game", aliases: [], source: { path: "data/items.json", line: 5 }, links: [], production: null, data: { origin: "csv", file: "data/items.json", data_path: '["items",0,"description"]', text: "a real item", rowClass: "flavor", status: "DRAFT" } },
    ];
    const localIdx = L.indexEntities(ents);
    const rows = R.buildReviewRows(ents, localIdx, []);
    assert.deepEqual(rows.map((r) => r.entityId).sort(), ["game_ok", "noncsv", "rev_pack"]);
    assert.equal(rows.find((r) => r.entityId === "game_ok")?.markable, true);
    assert.equal(rows.find((r) => r.entityId === "noncsv")?.markable, false);
    assert.match(R.readOnlyReason(rows.find((r) => r.entityId === "noncsv")), /not in the review sheet/i);
    assert.match(R.readOnlyReason({ kind: "lore", file: "docs/PLAN_MAP_VIBES.md" }), /not in the game/i);
  });

  test("formatReviewCountSummary clearly states lines and contracts", () => {
    assert.equal(
      R.formatReviewCountSummary({ total: 3941, lines: 3835, contracts: 106, filteredTotal: 3941, filteredLines: 3835, filteredContracts: 106 }),
      "3,835 lines · 106 contracts",
    );
    assert.equal(
      R.formatReviewCountSummary({ total: 3941, lines: 3835, contracts: 106, filteredTotal: 12, filteredLines: 10, filteredContracts: 2 }),
      "12 of 3,941 (10 lines, 2 contracts)",
    );
    assert.equal(
      R.formatReviewCountSummary({ total: 3835, lines: 3835, contracts: 106, filteredTotal: 50, filteredLines: 50, filteredContracts: 0, lineFiltered: true }),
      "50 of 3,835 lines",
    );
  });

  test("describeRowLocation renders plain words from data_path with raw tooltip and falls back honestly", () => {
    const localIdx = L.indexEntities([
      { id: "builder", kind: "trader", display: "Builder", aliases: [], source: { path: "data/traders.json", line: 1 }, links: [], production: null, data: {} },
      { id: "broker_2", kind: "quest_step", display: "Pier Watch", aliases: [], source: { path: "data/questlines.json", line: 1 }, links: [], production: null, data: {} },
    ]);
    const q = R.describeRowLocation({ kind: "line", file: "data/questlines.json", keyPath: '["questlines","builder","steps",1,"story"]', line: 12, speaker: "Builder", title: null }, localIdx);
    assert.equal(q.label, 'Quest "Builder" · step 2 · story text');
    assert.equal(q.title, 'data/questlines.json · ["questlines","builder","steps",1,"story"]');

    const qs = R.describeRowLocation({ kind: "line", file: "data/questlines.json", keyPath: "q:broker_2:story", line: 2, speaker: "Broker", title: null }, localIdx);
    assert.equal(qs.label, "Pier Watch · story text");
    assert.equal(qs.title, "data/questlines.json · q:broker_2:story");
    assert.doesNotMatch(qs.label, /questlines\.json|broker_2/);

    const tr = R.describeRowLocation({ kind: "line", file: "data/trader_relations.json", keyPath: '["traders","builder","lines","sore"]', line: 4, speaker: "Builder", title: null }, localIdx);
    assert.equal(tr.label, 'Trader Builder · line "sore"');

    const it = R.describeRowLocation({ kind: "line", file: "data/items.json", keyPath: '["items",0,"description"]', line: 1, speaker: "", title: null }, localIdx);
    assert.equal(it.label, "Item #1 · description");

    const fb = R.describeRowLocation({ kind: "line", file: "scenes/raids/raids_view.gd", keyPath: "line 99", line: 99, speaker: "", title: null }, localIdx);
    assert.equal(fb.label, "scenes/raids/raids_view.gd · line 99");
    assert.equal(fb.title, "scenes/raids/raids_view.gd · line 99");
  });

  test("findNextUncheckedIndex skips unmarkable read-only rows", () => {
    const mk = (id, unreviewed, markable) => ({
      row: {
        id, kind: "line", entityId: id, cls: "story", group: "g", groupId: "g",
        speaker: "", speakerRef: null, text: id, title: null, file: "a.json", keyPath: id, line: 1,
        status: unreviewed ? "DRAFT" : "OWNER-OK", unreviewed, placeholder: false, tooLong: null, haystack: id, markable,
      },
      cls: "story", groupId: "g", groupLabel: "g", indexInGroup: 0, groupSize: 3,
    });
    const entries = [mk("a", false, true), mk("ro", true, false), mk("b", true, true)];
    assert.equal(R.findNextUncheckedIndex(entries, 0, (r) => !r.unreviewed, (r) => r.markable), 2);
  });

  test("ReviewMarkQueue runs FIFO, coalesces unstarted same-row marks, isolates failures, retries, and guards undo", async () => {
    const sent = [];
    const resolvers = [];
    let failRow = null;
    const queue = new Q.ReviewMarkQueue((item) => new Promise((resolve) => {
      sent.push({ rowId: item.rowId, kind: item.kind, action: item.mark.action, note: item.mark.note });
      resolvers.push(() => {
        if (failRow === item.rowId) { failRow = null; resolve({ ok: false, error: "boom" }); }
        else resolve({ ok: true });
      });
    }));
    const none = { kind: "none", note: "", rewrite: "", contractNote: "" };
    const target = (id) => ({ file: "a.json", data_path: `["${id}"]`, where_seen: "", line: "1", seen: id });

    // Enqueue r1 (starts immediately), then r2 ok, then r2 redo (coalesces unstarted r2 ok!)
    queue.enqueue({ rowId: "r1", snippet: "one", kind: "ok", mark: { target: target("r1"), action: "ok" }, recordUndo: true, prevMark: none, nextMark: { ...none, kind: "ok" } });
    queue.enqueue({ rowId: "r2", snippet: "two", kind: "ok", mark: { target: target("r2"), action: "ok" }, recordUndo: true, prevMark: none, nextMark: { ...none, kind: "ok" } });
    queue.enqueue({ rowId: "r2", snippet: "two", kind: "redo", mark: { target: target("r2"), action: "redo", note: "fix it" }, recordUndo: true, prevMark: { ...none, kind: "ok" }, nextMark: { ...none, kind: "redo", note: "fix it" } });
    assert.equal(queue.getSnapshot().pendingCount, 2, "r1 in flight + coalesced r2 queued");
    assert.equal(queue.getSnapshot().undoStack.length, 2, "coalesced undo keeps single entry for r2");

    // Fail r1; queue MUST continue to r2 and keep r1 in failed list
    failRow = "r1";
    resolvers.shift()();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(queue.getSnapshot().failed.length, 1);
    assert.equal(queue.getSnapshot().failed[0].rowId, "r1");
    assert.equal(sent.length, 2);
    assert.equal(sent[1].kind, "redo", "r2 ended with the later redo mark");

    // Finish r2
    resolvers.shift()();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(queue.getSnapshot().pendingCount, 0);

    // Retry r1 succeeds and clears failed list
    assert.equal(queue.retry("r1"), true);
    resolvers.shift()();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(queue.getSnapshot().failed.length, 0);

    // Undo refuses to overwrite when mark changed since
    const changedMark = { kind: "edit", note: "", rewrite: "newer", contractNote: "" };
    const blocked = queue.popUndo(() => changedMark);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, "changed");
    assert.match(blocked.message, /two/);
    assert.match(blocked.message, /changed since/);
  });

  test("ReviewMarkQueue.popUndo behaves cleanly after coalesce and failed saves", async () => {
    const sent = [];
    const resolvers = [];
    const failRows = new Map();
    const queue = new Q.ReviewMarkQueue((item) => new Promise((resolve) => {
      sent.push({ rowId: item.rowId, kind: item.kind, action: item.mark.action, note: item.mark.note, text: item.mark.text });
      resolvers.push(() => {
        const err = failRows.get(`${item.rowId}:${item.kind}`);
        if (err) { failRows.delete(`${item.rowId}:${item.kind}`); resolve({ ok: false, error: err }); }
        else resolve({ ok: true });
      });
    }));
    const flush = () => new Promise((r) => setTimeout(r, 10));
    const none = { kind: "none", note: "", rewrite: "", contractNote: "" };
    const okSt = { ...none, kind: "ok" };
    const redoSt = (note) => ({ ...none, kind: "redo", note });
    const editSt = (text) => ({ ...none, kind: "edit", rewrite: text });
    const target = (id) => ({ file: "a.json", data_path: `["${id}"]`, where_seen: "", line: "1", seen: id });

    // 1) Coalesce unstarted marks after an earlier saved mark, then popUndo before sending:
    //    cancels the coalesced mark without sending and restores latestSeq so the earlier save can still be undone.
    queue.enqueue({ rowId: "r1", snippet: "one", kind: "ok", mark: { target: target("r1"), action: "ok" }, recordUndo: true, prevMark: none, nextMark: okSt });
    resolvers.shift()();
    await flush();
    assert.equal(queue.getSnapshot().undoStack.length, 1);

    // Block queue with r2 in flight, then queue + coalesce two marks for r1.
    queue.enqueue({ rowId: "r2", snippet: "two", kind: "ok", mark: { target: target("r2"), action: "ok" }, recordUndo: true, prevMark: none, nextMark: okSt });
    queue.enqueue({ rowId: "r1", snippet: "one", kind: "redo", mark: { target: target("r1"), action: "redo", note: "first" }, recordUndo: true, prevMark: okSt, nextMark: redoSt("first") });
    queue.enqueue({ rowId: "r1", snippet: "one", kind: "edit", mark: { target: target("r1"), action: "edit", text: "second" }, recordUndo: true, prevMark: redoSt("first"), nextMark: editSt("second") });
    assert.equal(queue.getSnapshot().pendingCount, 2, "r2 in flight + coalesced r1 edit queued");
    assert.equal(queue.getSnapshot().undoStack.length, 3, "undo stack keeps r1(ok), r2(ok), r1(edit)");

    const cancelCoalesced = queue.popUndo(() => okSt);
    assert.equal(cancelCoalesced.ok, true);
    assert.equal(cancelCoalesced.record.didAction, "edit");
    assert.deepEqual(cancelCoalesced.restore, { target: target("r1"), action: "ok" }, "preserves original pre-coalesce prevMark");
    assert.equal(queue.getSnapshot().pendingCount, 1, "unstarted coalesced mark canceled without round-trip");
    assert.equal(sent.length, 2, "only r1(ok) and r2(ok) were ever sent");

    // Finish r2, undo r2, then undo the original r1(ok) — latestSeq must still match!
    resolvers.shift()();
    await flush();
    const undoR2 = queue.popUndo(() => okSt);
    assert.equal(undoR2.ok, true);
    assert.equal(undoR2.record.rowId, "r2");
    resolvers.shift()();
    await flush();

    // 2) Follow-up save on r1 fails: undoStack drops the failed entry AND restores latestSeq to r1(ok).
    failRows.set("r1:redo", "disk full");
    queue.enqueue({ rowId: "r1", snippet: "one", kind: "redo", mark: { target: target("r1"), action: "redo", note: "oops" }, recordUndo: true, prevMark: okSt, nextMark: redoSt("oops") });
    resolvers.shift()();
    await flush();
    assert.equal(queue.getSnapshot().failed.length, 1);
    assert.equal(queue.getSnapshot().failed[0].rowId, "r1");
    assert.equal(queue.getSnapshot().undoStack.length, 1, "failed redo dropped from undo stack");

    const undoOriginalR1 = queue.popUndo(() => okSt);
    assert.equal(undoOriginalR1.ok, true, "prior saved mark on same row remains undoable after a failed follow-up save");
    assert.equal(undoOriginalR1.record.didAction, "ok");
    assert.deepEqual(undoOriginalR1.restore, { target: target("r1"), action: "clear" });
    assert.equal(queue.getSnapshot().failed.length, 0, "undo supersedes failed state for that row");
    resolvers.shift()();
    await flush();

    // 3) Coalesced mark actually saves -> popUndo restores original pre-queue mark (none -> clear), not the superseded mark.
    queue.enqueue({ rowId: "r3", snippet: "three", kind: "ok", mark: { target: target("r3"), action: "ok" }, recordUndo: true, prevMark: none, nextMark: okSt });
    queue.enqueue({ rowId: "r4", snippet: "four", kind: "ok", mark: { target: target("r4"), action: "ok" }, recordUndo: true, prevMark: none, nextMark: okSt });
    queue.enqueue({ rowId: "r4", snippet: "four", kind: "redo", mark: { target: target("r4"), action: "redo", note: "better" }, recordUndo: true, prevMark: okSt, nextMark: redoSt("better") });
    resolvers.shift()();
    await flush();
    resolvers.shift()();
    await flush();
    const undoCoalescedSaved = queue.popUndo(() => redoSt("better"));
    assert.equal(undoCoalescedSaved.ok, true);
    assert.equal(undoCoalescedSaved.record.didAction, "redo");
    assert.deepEqual(undoCoalescedSaved.restore, { target: target("r4"), action: "clear" }, "undoes back to none, skipping superseded ok");
    resolvers.shift()();
    await flush();

    // 4) In-flight mark fails while a newer mark for the same row is queued and succeeds:
    //    failed undo entry is dropped and newer mark's prevMark points back to real saved state (none), not failed ok.
    failRows.set("r5:ok", "timeout");
    queue.enqueue({ rowId: "r5", snippet: "five", kind: "ok", mark: { target: target("r5"), action: "ok" }, recordUndo: true, prevMark: none, nextMark: okSt });
    queue.enqueue({ rowId: "r5", snippet: "five", kind: "redo", mark: { target: target("r5"), action: "redo", note: "fix" }, recordUndo: true, prevMark: okSt, nextMark: redoSt("fix") });
    resolvers.shift()(); // r5:ok fails
    await flush();
    resolvers.shift()(); // r5:redo succeeds
    await flush();
    assert.equal(queue.getSnapshot().failed.length, 0, "superseded failure does not stay failed");

    const undoR5Redo = queue.popUndo(() => redoSt("fix"));
    assert.equal(undoR5Redo.ok, true);
    assert.equal(undoR5Redo.record.didAction, "redo");
    assert.deepEqual(undoR5Redo.restore, { target: target("r5"), action: "clear" }, "restores real pre-failure mark (none), not failed ok");
    resolvers.shift()();
    await flush();

    // After undoing r5:redo, only r3:ok remains (no orphaned r5:ok left on the stack).
    const topAfter = queue.getSnapshot().undoStack[queue.getSnapshot().undoStack.length - 1];
    assert.equal(topAfter.rowId, "r3");
  });
});

test("real EFI (if /tmp snapshot present): counts", { skip: !existsSync("/tmp/sbv3_snap.json") }, () => {
  const s = JSON.parse(readFileSync("/tmp/sbv3_snap.json", "utf8"));
  const i = L.indexEntities(s.entities);
  const items = L.buildListItems(s);
  const rows = R.buildReviewRows(s.entities, i, items);
  console.log("EFI rows", rows.length, R.classCounts(rows), "contracts", rows.filter((r) => r.kind === "contract").length, "tooLong", rows.filter((r) => r.tooLong).length, "scopes", L.scopeCounts(items));
  assert.equal(rows.filter((r) => r.kind === "contract").length, 92);
});
