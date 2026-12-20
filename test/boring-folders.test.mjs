// B11b: Normal-mode sidebar project folders (docs/PLAN_BORING_MODE_B10.md).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { transformSync } from "rolldown/utils";

const dir = mkdtempSync(join(tmpdir(), "vs-b11b-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const read = (f) => readFileSync(resolve(import.meta.dirname, "..", "src", f), "utf8");
writeFileSync(join(dir, "teams.mjs"), `
export const isTeamAsleep = (team, cfg) => !!(cfg.folders || []).find((f) => f.name === team.folder)?.asleep;
export const refreshTeams = async () => { globalThis.__refreshed = (globalThis.__refreshed ?? 0) + 1; return true; };`);
writeFileSync(join(dir, "boringFolders.mjs"), transformSync("boringFolders.ts", read("boringFolders.ts"), { lang: "ts" }).code.replace("./teams.ts", "./teams.mjs"));
const F = await import(pathToFileURL(join(dir, "boringFolders.mjs")).href);

const view = (id, folder) => ({ team: { id, name: id, folder, lanes: [] }, members: [] });
const folders = [{ name: "Backlog", asleep: true }, { name: "Ideas", asleep: false }];
const views = [view("a"), view("b", "Backlog"), view("c", "Ghost"), view("d", "Ideas"), view("e", "Backlog")];

test("partitionViews: unfoldered + unknown-folder projects stay active, folders keep order", () => {
  const stat = (v) => ({ needsYou: v.team.id === "b" ? 2 : v.team.id === "e" ? 1 : 0, err: v.team.id === "e" });
  const { activeViews, folderGroups } = F.partitionViews(views, folders, stat);
  assert.deepEqual(activeViews.map((v) => v.team.id), ["a", "c"]);
  assert.deepEqual(folderGroups.map((g) => g.folder.name), ["Backlog", "Ideas"]);
  assert.equal(folderGroups[0].count, 2);
  assert.equal(folderGroups[0].needsYou, 3);
  assert.equal(folderGroups[0].err, true);
  assert.equal(folderGroups[1].needsYou, 0);
});

test("isViewAsleep / filterAwakeViews drop asleep-folder projects only", () => {
  assert.equal(F.isViewAsleep(views[1], folders), true);
  assert.equal(F.isViewAsleep(views[2], folders), false);
  assert.deepEqual(F.filterAwakeViews(views, folders).map((v) => v.team.id), ["a", "c", "d"]);
});

test("R11 fixes (source): Ctrl+J skips asleep projects, honest Wake label, a11y, open-folder migration", () => {
  const app = read("App.tsx");
  const ade = read("BoringAde.tsx");
  const home = read("BoringHome.tsx");
  assert.match(app, /topNeedsYouId\(filterAwakeViews\(derived\(\)\.views, getFolders\(\)/);
  assert.deepEqual(F.filterAwakeViews(views, folders).map((v) => v.team.id).filter((id) => id === "b" || id === "e"), []);
  assert.match(ade, /Wake project/);
  assert.match(ade, /op: "setTeamFolder", teamId: view\.team\.id, folder: null/);
  assert.match(home, /aria-label=\{`\$\{folder\.asleep \? "Wake" : "Sleep"\} folder \$\{folder\.name\}\x60\}/);
  assert.match(home, /migrateOpenFolder\(folder\.name, name\)/);
  assert.match(home, /migrateOpenFolder\(folder\.name\)/);
});

test("Home shows folder actions only for editable folders and keeps Sleep expandable", () => {
  const home = read("BoringHome.tsx");
  assert.match(home, /folder\.name !== SLEEP_FOLDER_NAME && <div className="home-folder-controls">[\s\S]*Rename folder…[\s\S]*Delete folder[\s\S]*Wake folder[\s\S]*<\/div>\}\s*<details/);
});

test("Rail closes unchanged renames and migrates the collapse preference", () => {
  const rail = read("ShellV2ProjectRail.tsx");
  assert.match(rail, /if \(name === from\) \{\s*dialogRef\.current\?\.close\(\);\s*return;/);
  assert.match(rail, /migrateLastFolder\(from, name\);[\s\S]*delete next\[from\];\s*rememberCollapsed\(next\)/);
});

test("R11-6/R11-2 (source): light error badge stays red and asleep group uses Home badges", () => {
  const css = read("boring.css");
  const home = read("BoringHome.tsx");
  const homeCss = read("boringHome.css");
  assert.match(css, /\[data-theme="light"\] \.boring-badge:not\(\.muted\):not\(\.err\) \{ background: #8a5700/);
  assert.match(css, /\.boring-badge\.err \{ background: var\(--st-err\)/);
  assert.doesNotMatch(css, /\.boring-badge:not\(\.muted\) \{ background: #8a5700/);
  assert.match(home, /folder\.asleep && <span className="home-badge">Asleep/);
  assert.match(home, /className="home-badge" data-status=\{err \? "error" : "needs you"\}/);
  assert.match(homeCss, /\.home-badge\[data-status="error"\].*color: var\(--st-err\)/);
});

test("folderSlug", () => assert.equal(F.folderSlug("Back log!"), "back-log"));

test("patchTeamsFolder PATCHes /api/teams and refreshes; surfaces server errors", async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push([url, init]); return calls.length === 1 ? { ok: true, json: async () => ({}) } : { ok: false, status: 409, json: async () => ({ error: "conflict" }) }; };
  const ok = await F.patchTeamsFolder({ op: "setFolderAsleep", name: "Backlog", asleep: false }, "r1");
  assert.equal(ok.ok, true);
  assert.equal(calls[0][0], "/api/teams");
  assert.equal(calls[0][1].method, "PATCH");
  assert.deepEqual(JSON.parse(calls[0][1].body), { op: "setFolderAsleep", name: "Backlog", asleep: false, revision: "r1" });
  assert.equal(globalThis.__refreshed, 1);
  const bad = await F.patchTeamsFolder({ op: "deleteFolder", name: "x" });
  assert.deepEqual(bad, { ok: false, error: "conflict" });
});

test("Home wiring (source): folder rows, toggle, asleep bar, awake-only inbox, menu items, R10 polish", () => {
  const ade = read("BoringAde.tsx");
  const pal = read("CommandPalette.tsx");
  const app = read("App.tsx");
  const home = read("BoringHome.tsx");
  assert.match(home, /aria-label=\{folder\.name\} className="home-folder"/);
  assert.match(home, /op: "setFolderAsleep", name: folder\.name, asleep: !folder\.asleep/);
  assert.match(home, /vs\.boringOpenFolders/);
  assert.match(home, /open=\{openFolders\[folder\.name\] \?\? !folder\.asleep\}/);
  assert.match(home, />Asleep<\/span>/);
  assert.match(home, /Rename folder…/);
  assert.match(home, /Delete folder/);
  assert.match(ade, /<BoringInbox views=\{awakeViews\}/);
  assert.match(ade, /boring-asleep-bar/);
  assert.match(ade, /boring-asleep-wake-btn/);
  assert.match(ade, /Asleep · Automated wake-ups paused/);
  assert.match(home, /activeViews\.map[\s\S]*folderGroups\.map/);
  assert.match(pal, /Move to \$\{f\.name\}/);
  assert.match(pal, /Remove from folder/);
  assert.match(pal, /New folder…/);
  assert.match(app, /useAttentionTitle\(filterAwakeViews\(/);
  assert.match(app, /folders=\{getFolders\(\)\}/);
  assert.ok(!/Hypnospace/.test(ade.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, "")));
});

function withStore(fn) {
  const m = new Map();
  const prev = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, String(v)), removeItem: (k) => void m.delete(k) };
  try { fn(m); } finally { if (prev === undefined) delete globalThis.localStorage; else globalThis.localStorage = prev; }
}

test("B11d lastFolder helpers: set/get/clear, rename, delete, corrupt JSON, no localStorage", () => {
  assert.equal(F.LAST_FOLDER_KEY, "vs.boringLastFolder");
  assert.equal(F.getLastFolder("a"), undefined);
  F.setLastFolder("a", "x");
  withStore((m) => {
    assert.equal(F.getLastFolder("a"), undefined);
    F.setLastFolder("a", "Backlog");
    F.setLastFolder("b", "Backlog");
    F.setLastFolder("c", "Ideas");
    assert.equal(F.getLastFolder("a"), "Backlog");
    F.migrateLastFolder("Backlog", "Later");
    assert.equal(F.getLastFolder("a"), "Later");
    assert.equal(F.getLastFolder("b"), "Later");
    assert.equal(F.getLastFolder("c"), "Ideas");
    F.migrateLastFolder("Later");
    assert.equal(F.getLastFolder("a"), undefined);
    assert.equal(F.getLastFolder("c"), "Ideas");
    F.setLastFolder("c", null);
    assert.equal(F.getLastFolder("c"), undefined);
    m.set("vs.boringLastFolder", "{not json");
    assert.equal(F.getLastFolder("a"), undefined);
    F.setLastFolder("a", "Z");
    assert.equal(F.getLastFolder("a"), "Z");
    m.set("vs.boringLastFolder", "[1]");
    assert.equal(F.getLastFolder("a"), undefined);
  });
});

test("B11d (source): Back to <lastFolder>, Remove/Wake remember folder, Home sleep and folder migration", () => {
  const cp = read("CommandPalette.tsx");
  const ade = read("BoringAde.tsx");
  const home = read("BoringHome.tsx");
  assert.match(cp, /getLastFolder\(view\.team\.id\)/);
  assert.match(cp, /label: `Back to \$\{back\}`/);
  assert.match(cp, /f\.name !== back/);
  assert.match(cp, /if \(r\.ok\) setLastFolder\(view\.team\.id, cur\)/);
  assert.match(cp, /if \(r\.ok\) setLastFolder\(view\.team\.id, null\)/);
  assert.match(ade, /setLastFolder\(view\.team\.id, prev \?\? null\)/);
  assert.match(home, /setLastFolder\(team\.id, folder\.name\)/);
  assert.match(home, /migrateLastFolder\(folder\.name, name\)/);
  assert.match(home, /migrateLastFolder\(folder\.name\)/);
  assert.match(home, /getLastFolder\(team\.id\)/);
  assert.match(home, /teamCtxItems\(view, \{ folders \}\)/);
});
