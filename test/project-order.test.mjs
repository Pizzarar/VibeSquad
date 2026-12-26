import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "rolldown/utils";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

// PLAN_PROJECT_ORDER O1 (+O2 source checks): order + Main model, pure.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = (f) => readFileSync(join(root, "src", f), "utf8");
const dir = mkdtempSync(join(tmpdir(), "po-"));
writeFileSync(join(dir, "projectOrder.mjs"), transformSync("projectOrder.ts", src("projectOrder.ts"), { lang: "ts" }).code);
const po = await import(pathToFileURL(join(dir, "projectOrder.mjs")).href); // a C:\ path is not an import URL on win32

const T = (id, folder, main) => ({ id, name: id, ...(folder ? { folder } : {}), ...(main ? { main: true } : {}) });
const ids = (ts) => ts.map((t) => t.id);
const known = new Set(["Backlog", "Work"]);

test("at most one Main: setting one clears the rest, unsetting drops the key", () => {
  const a = po.setMainTeams([T("a", null, true), T("b"), T("c")], "c", true);
  assert.deepEqual(a.filter((t) => t.main).map((t) => t.id), ["c"]);
  assert.ok(!("main" in a[0]));
  const off = po.setMainTeams(a, "c", false);
  assert.ok(off.every((t) => !("main" in t)));
});

test("Main renders first regardless of folder; order unchanged with no Main", () => {
  const views = [T("a"), T("b", "Work"), T("c", "Backlog", true), T("d")].map((team) => ({ team }));
  assert.deepEqual(ids(po.orderViews(views).map((v) => v.team)), ["c", "a", "b", "d"]);
  const plain = views.map((v) => ({ team: { ...v.team, main: undefined } }));
  assert.equal(po.orderViews(plain), plain, "no Main = same array, same order");
  assert.equal(po.mainView(views).team.id, "c");
  assert.equal(po.mainView(plain), null);
});

test("Move up/down swaps within the same folder/list only; ends are inert", () => {
  const teams = [T("a"), T("w1", "Work"), T("b"), T("w2", "Work"), T("c")];
  assert.deepEqual(ids(po.moveTeam(teams, "b", "up", known)), ["b", "w1", "a", "w2", "c"]);
  assert.deepEqual(ids(po.moveTeam(teams, "w1", "down", known)), ["a", "w2", "b", "w1", "c"]);
  assert.equal(po.moveTeam(teams, "a", "up", known), teams);
  assert.equal(po.moveTeam(teams, "c", "down", known), teams);
  assert.equal(po.canMove(teams, "a", "up", known), false);
  assert.equal(po.canMove(teams, "a", "down", known), true);
  assert.equal(po.canMove(teams, "w2", "down", known), false);
  // an unknown folder name counts as the unfoldered list, like partitionViews
  assert.equal(po.canMove([T("a"), T("x", "Gone")], "x", "up", known), true);
});

test("drop reorders inside one list and refuses cross-list drops", () => {
  const teams = [T("a"), T("w1", "Work"), T("b"), T("c")];
  assert.deepEqual(ids(po.dropTeam(teams, "c", "a", "before", known)), ["c", "a", "w1", "b"]);
  assert.deepEqual(ids(po.dropTeam(teams, "a", "b", "after", known)), ["w1", "b", "a", "c"]);
  assert.equal(po.dropTeam(teams, "a", "w1", "after", known), teams, "other folder: no-op");
  assert.equal(po.dropTeam(teams, "a", "a", "after", known), teams);
  assert.equal(po.dropTeam(teams, "b", "c", "before", known), teams, "already there: no write");
});

test("ops persist the new array order through save, serialized, and roll back on a failed save", async () => {
  let cur = [T("a"), T("b"), T("c")];
  const saves = [];
  let rolled = 0, ok = true;
  const ops = po.createOrderOps({
    save: async (u) => { saves.push(ids(u(cur))); if (ok) cur = u(cur); return { disk: ok }; },
    rollback: () => { rolled++; },
  });
  await Promise.all([ops.move("c", "up", known), ops.move("c", "up", known), ops.setMain("b", true)]);
  assert.deepEqual(saves[0], ["a", "c", "b"]);
  assert.deepEqual(saves[1], ["c", "a", "b"], "second write sees the first");
  assert.deepEqual(ids(cur), ["c", "a", "b"]);
  assert.equal(cur.find((t) => t.main).id, "b");
  assert.equal(rolled, 0);
  await ops.drop("a", "c", "before", known); // b is Main now: hidden, so the visible list is c, a
  assert.deepEqual(ids(cur), ["a", "c", "b"]);
  ok = false;
  assert.equal(await ops.move("c", "up", known), false);
  assert.equal(rolled, 1, "failed save rolls back to disk");
});

test("menu labels flip and disable at the ends (source)", () => {
  const cp = src("CommandPalette.tsx");
  assert.match(cp, /isMain \? "Unset main project" : "Make main project"/);
  assert.match(cp, /label: "Move up", disabled: !canMove\(order, view\.team\.id, "up", known\)/);
  assert.match(cp, /label: "Move down", disabled: !canMove\(order, view\.team\.id, "down", known\)/);
  assert.match(cp, /projectOrder\.setMain\(view\.team\.id, !isMain\)/);
  const idx = cp.indexOf("Make main project"), opts = cp.lastIndexOf("if (opts)", idx);
  assert.match(cp, /export function teamCtxItems\(view: TeamView, opts\?: \{ folders: FolderDef\[\];/);
  assert.ok(opts > 0 && cp.indexOf("return items;", idx) > idx, "Normal-only: inside the opts block (folders required when opts is passed), so Psycho gets none");
  assert.match(src("teams.ts"), /main\?: boolean;/);
  assert.match(src("projectOrderActions.ts"), /saveTeams\(\(cur\) => update\(cur\) as TeamDef\[\]\)[\s\S]*rollback: resetTeamsToDisk/);
});

test("Home sources its order from teams.json via buildTeamViews; Main is lifted out by mainView", () => {
  assert.match(src("teams.ts"), /const all = \[\.\.\.TEAMS, UNASSIGNED\]/);
  assert.match(src("BoringHome.tsx"), /partitionViews\(projects\.filter\(view => view !== main\), folders/);
});

test("O2: Main is first on Home, highlighted, with an Open target to the Buddy chat", () => {
  const home = src("BoringHome.tsx"), css = src("boringHome.css"), ade = src("BoringAde.tsx");
  assert.match(home, /main && card\(main,[^\n]*\n\s*\{activeViews\.map/);
  assert.match(home, /data-main=\{isMain \|\| undefined\}/);
  assert.match(home, /aria-label=\{`Open \$\{team\.name\} Buddy chat`\} onClick=\{\(\) => onOpenMain\(view\)\}/);
  assert.match(ade, /onOpenMain=\{v => pickCore\("_riffbot",/);
  assert.match(css, /\.home-project-card\[data-main\] \{ border-color: var\(--accent\)/);
});

test("O2: drag uses pointer events (mouse + touch), same-list guard, drop persists through projectOrder.drop", () => {
  const home = src("BoringHome.tsx"), css = src("boringHome.css");
  assert.match(home, /onPointerDown=[\s\S]*setPointerCapture/);
  assert.match(home, /dataset\.orderGroup !== current\.group/, "cross-list targets are ignored");
  assert.match(home, /projectOrder\.drop\(current\.id, current\.over, current\.where, knownFolders\)/);
  assert.match(css, /\.home-drag-grip \{[^}]*touch-action: none/);
  assert.match(css, /\[data-drop="before"\] \{ box-shadow: inset 0 2px 0 var\(--accent\)/);
  assert.doesNotMatch(src("App.tsx"), /home-drag-grip/);
});

test("r1: Main sharing a list is never a visible neighbour (Move up/down, drop)", () => {
  const M = (id, folder) => T(id, folder, true);
  // Main first in the list: the first visible row's Move up is disabled, not a hidden swap
  let teams = [M("m"), T("a"), T("b")];
  assert.equal(po.canMove(teams, "a", "up", known), false);
  assert.equal(po.moveTeam(teams, "a", "up", known), teams);
  assert.equal(po.canMove(teams, "a", "down", known), true);
  // Main last: the last visible row's Move down is disabled
  teams = [T("a"), T("b"), M("m")];
  assert.equal(po.canMove(teams, "b", "down", known), false);
  assert.equal(po.moveTeam(teams, "b", "down", known), teams);
  // Main between two visible rows: one click moves one visible step, Main keeps its slot
  teams = [T("a"), M("m"), T("b")];
  assert.deepEqual(ids(po.moveTeam(teams, "a", "down", known)), ["b", "m", "a"]);
  assert.deepEqual(ids(po.moveTeam(teams, "b", "up", known)), ["b", "m", "a"]);
  // Main has no Move of its own
  assert.equal(po.canMove(teams, "m", "up", known), false);
  assert.equal(po.canMove(teams, "m", "down", known), false);
  assert.equal(po.moveTeam(teams, "m", "down", known), teams);
  // Same list only: a Main in another folder never interferes
  teams = [T("a"), M("m", "Work"), T("b")];
  assert.deepEqual(ids(po.moveTeam(teams, "a", "down", known)), ["b", "m", "a"]);
  // drop: never onto/with Main; a drop that only hops the hidden Main slot is not a write
  teams = [T("a"), M("m"), T("b")];
  assert.equal(po.dropTeam(teams, "a", "m", "after", known), teams);
  assert.equal(po.dropTeam(teams, "m", "a", "before", known), teams);
  assert.equal(po.dropTeam(teams, "a", "b", "before", known), teams, "visibly identical = no write");
  assert.deepEqual(ids(po.dropTeam(teams, "b", "a", "before", known)), ["b", "a", "m"].sort((x, y) => 0) && ["b", "a", "m"]);
});

test("r1: the Main menu has no Move items and Home drag cancels on Escape", () => {
  const cp = src("CommandPalette.tsx"), home = src("BoringHome.tsx");
  assert.match(cp, /if \(!isMain\) \{\s*items\.push\(\{ label: "Move up"/);
  assert.match(home, /event\.key === "Escape"[\s\S]{0,90}finishDrag\(false\)/);
  assert.match(home, /releasePointerCapture/);
  assert.match(home, /dragRef\.current = next;\s*setDrag\(next\)/);
  assert.match(home, /const reorderable = !isMain/);
  assert.match(home, /className="home-drag-grip" aria-hidden="true"/);
});

test("r1: phone project picker lists Main first, supports sort modes and Move up/down via projectOrder (no drag)", () => {
  const ph = src("PhoneCockpit.tsx");
  const ps = src("phoneProjectSort.ts");
  assert.match(ph, /import \{ canMove, orderViews \} from "\.\/projectOrder"/);
  assert.match(ph, /import \{ knownFolderNames, projectOrder \} from "\.\/projectOrderActions"/);
  assert.match(ph, /groupPhoneViews\(views, folders, projectSort/);
  assert.match(ph, /projectOrder\.move\(v\.team\.id, "up", knownFolders\)/);
  assert.match(ph, /projectOrder\.move\(v\.team\.id, "down", knownFolders\)/);
  assert.match(ps, /orderViews\(\[\.\.\.views\]\)/);
  assert.ok(!/boring-drag-grip|home-drag-grip/.test(ph));
  const views = [T("a"), T("b"), T("c", null, true)].map((team) => ({ team }));
  assert.deepEqual(po.orderViews(views).map((v) => v.team.id), ["c", "a", "b"]);
});

// MM1 (@ui-bois): Main project pin marker, skip-if-absent + reduced motion (src/MainMarker.tsx + MainMarker.css).
test("MM1 main marker renders nothing until the sheet loads, decorative, blink contract", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const root = resolve(import.meta.dirname, "..");
  const tsx = readFileSync(resolve(root, "src", "MainMarker.tsx"), "utf8");
  const home = readFileSync(resolve(root, "src", "BoringHome.tsx"), "utf8");
  const css = readFileSync(resolve(root, "src", "MainMarker.css"), "utf8");
  assert.match(tsx, /const ok = useImageOk\(sheet\);\s*if \(!ok\) return null;/);
  assert.match(tsx, /aria-hidden="true"/);
  assert.match(home, /\{isMain && <><MainMarker \/>/);
  assert.match(css, /\.boring-main-marker \{[^}]*background-size: 300% 100%[^}]*image-rendering: pixelated[^}]*animation: main-marker-blink 4s/);
  assert.match(css, /@keyframes main-marker-blink \{[^@]*50% 0[^@]*100% 0/);
  assert.match(css, /prefers-reduced-motion: reduce\) \{[^}]*\.boring-main-marker \{ animation: none; \}/);
});

test("MM1 mainMarkerSheetSrc picks the theme and the 1x/2x sheet by device px", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const dir = mkdtempSync(join(tmpdir(), "mm1-"));
  const code = transformSync("MainMarker.tsx", readFileSync(join(root, "src", "MainMarker.tsx"), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } }).code
    .replace(/import "\.\/MainMarker\.css";/, "")
    .replace(/from "\.\/pins"/, 'from "./pins.mjs"').replace(/from "\.\/uiScale"/, 'from "./uiScale.mjs"').replace(/from "\.\/useBotFace"/, 'from "./useBotFace.mjs"');
  writeFileSync(join(dir, "MainMarker.mjs"), code);
  writeFileSync(join(dir, "pins.mjs"), 'export function integerSheetSrc(base, devicePx = 32) { return Math.round(devicePx) % 32 === 0 ? `${base}@2x.png` : `${base}.png`; }');
  writeFileSync(join(dir, "uiScale.mjs"), "export const snapDeviceSize = () => ({ device: 16, css: 16 }); export const useUiScale = () => 1;");
  writeFileSync(join(dir, "useBotFace.mjs"), 'export const useDpr = () => 1; export const useImageOk = () => false; export const useTheme = () => "dark";');
  const { mainMarkerSheetSrc } = await import(pathToFileURL(join(dir, "MainMarker.mjs")).href);
  assert.equal(mainMarkerSheetSrc("dark", 16), "/ui/main-marker-dark.png");
  assert.equal(mainMarkerSheetSrc("light", 16), "/ui/main-marker-light.png");
  assert.equal(mainMarkerSheetSrc("dark", 32), "/ui/main-marker-dark@2x.png");
  assert.equal(mainMarkerSheetSrc("light", 32), "/ui/main-marker-light@2x.png");
});
