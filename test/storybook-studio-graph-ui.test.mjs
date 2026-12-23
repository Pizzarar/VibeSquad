// B6 Studio graph in a real browser (Chromium + Vite + the real Studio API): double-click and Shift+Enter drill,
// Escape and browser Back return to the quest web, focus on drill/return, one tab stop per node plus a skip link,
// the findings drawer scrolled into view with focus, off-screen reveal, cycle back-edge routing, Fit view on a
// 150-quest web, full-title tooltips, scoped counts, cold finding links, and the 390 px phone layout.
// Set STUDIO_UI_SHOTS=<dir> to save 1440 and 390 screenshots. Skips loudly when no Playwright/Chromium is available.
import "./setup/hermetic.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { REPO_ROOT, withStepTimeout, closeBrowser, findBrowser, resolvePlaywright, browserSkipReason } from "../scripts/ui-overlap/env.mjs";

const fromRepo = (mod) => import(pathToFileURL(path.join(REPO_ROOT, mod)).href);
const T = { timeout: 180_000 };
const SHOTS = process.env.STUDIO_UI_SHOTS || "";
let pw, exe, unavailable, vite, browser, origin, temp, teams;

/** The reviewer's large fixture: 15 chains of 10 quests, long titles every 7th, missing references, chain-end unlocks. */
function writeBigWeb(repo) {
  fs.cpSync(path.join(REPO_ROOT, "test/fixtures/story/studio"), path.join(repo, "studio"), { recursive: true });
  const dir = path.join(repo, "studio/narrative/quests");
  for (const file of fs.readdirSync(dir)) fs.rmSync(path.join(dir, file));
  const id = (n) => `quest.s${String(n).padStart(3, "0")}`;
  for (let chain = 0; chain < 15; chain++) for (let row = 0; row < 10; row++) {
    const n = chain * 10 + row;
    const req = row > 0 ? [id(n - 1)] : [];
    if (n % 9 === 4) req.push(`quest.missing_${n}`);
    const lines = ["schemaVersion: 1", `id: ${id(n)}`,
      `title: ${JSON.stringify(n % 7 === 0 ? `Recover the drowned lighthouse keeper's journal ${n}` : `Quest ${n}`)}`,
      `giver: ${chain % 2 ? "npc.ada" : "npc.keeper"}`, `act: ${chain % 3 + 1}`];
    if (req.length) lines.push(`requires: { quests: [${req.join(", ")}] }`);
    lines.push("steps:", "  - id: find", `    text: Find the hidden token ${n}.`);
    if (n % 10 === 3) lines.push("    dialogue: dlg.arrival");
    lines.push("outcomes:", "  - id: done");
    if (row === 9) lines.push(`    unlocks: [${id(((chain + 1) % 15) * 10)}]`);
    fs.writeFileSync(path.join(dir, `s${n}.yaml`), lines.join("\n") + "\n");
  }
}

before(async () => {
  pw = resolvePlaywright({ npx: false });
  exe = findBrowser();
  unavailable = browserSkipReason({ pw, exe });
  if (unavailable) return;
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-graph-ui-"));
  teams = ["coast", "big"].map((id) => {
    const repo = path.join(temp, id);
    execFileSync("git", ["init", "-q", repo]);
    if (id === "coast") fs.cpSync(path.join(REPO_ROOT, "test/fixtures/story/studio"), path.join(repo, "studio"), { recursive: true });
    else writeBigWeb(repo);
    return { id, name: id === "coast" ? "Coastline Lighthouse Chronicles" : "Big Web", color: "#67a5f8", studioEnabled: true, lanes: [], paths: [repo] };
  });
  const teamsFile = path.join(temp, "teams.json");
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  fs.writeFileSync(teamsFile, JSON.stringify({ teams }));
  const { createVibesquadMiddleware } = await fromRepo("server/vibesquad-api.mjs");
  const read = createRequire(path.join(REPO_ROOT, "package.json"));
  const { createServer } = await import(pathToFileURL(read.resolve("vite")).href);
  const mw = createVibesquadMiddleware(REPO_ROOT, { storybook: { resolvePath: (p) => p } });
  vite = await createServer({
    configFile: false, root: REPO_ROOT, cacheDir: path.join(temp, "vite-cache"), logLevel: "silent",
    define: { __VS_APP_VERSION__: JSON.stringify("studio-graph-ui") },
    server: { host: "127.0.0.1", port: 0, fs: { allow: [REPO_ROOT, fs.realpathSync(path.join(REPO_ROOT, "node_modules"))] } },
    plugins: [{ name: "studio-graph-ui-api", configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!/^\/(api\/|__vibesquad\/)/.test(req.url)) return next();
        return mw(req, res, () => { res.writeHead(404); res.end(); });
      });
    } }],
  });
  await vite.listen();
  origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
  browser = await withStepTimeout("chromium.launch", pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"] }), 50_000);
});

after(async () => {
  await closeBrowser(browser, { force: true });
  if (vite) { vite.httpServer?.closeAllConnections(); await vite.close(); }
  if (temp) fs.rmSync(temp, { recursive: true, force: true });
});

async function open(width, height, url, { cached = true } = {}) {
  const { getLocalToken } = await fromRepo("server/auth.mjs");
  const ctx = await browser.newContext({ extraHTTPHeaders: { "x-vibesquad-token": getLocalToken() }, viewport: { width, height }, colorScheme: "dark" });
  await ctx.addInitScript(() => localStorage.setItem("vs.skin", "off"));
  if (cached) await ctx.addInitScript((value) => localStorage.setItem("vibesquad.teams", JSON.stringify({ teams: value, revision: "qa" })), teams);
  ctx.setDefaultTimeout(15_000);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + url);
  await page.getByTestId("studio-workspace").getByRole("heading", { name: "Outline" }).waitFor();
  return { ctx, page, errors };
}
const node = (page, id) => page.locator(`.react-flow__node[data-id="${id}"] .studio-flow-node-main`);
const focusedNodeId = (page) => page.evaluate(() => document.activeElement?.closest(".react-flow__node")?.getAttribute("data-id") ?? document.activeElement?.tagName ?? "");
const transform = (page) => page.locator(".react-flow__viewport").evaluate((el) => el.style.transform);
const sceneTitle = (page) => page.locator(".studio-graph-heading strong").innerText();
async function settle(page) { await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))); await page.waitForTimeout(250); }
async function insideCanvas(page, locator) {
  const [box, canvas] = await Promise.all([locator.boundingBox(), page.getByTestId("studio-flow-canvas").boundingBox()]);
  return Boolean(box && box.x >= canvas.x - 1 && box.y >= canvas.y - 1 && box.x + box.width <= canvas.x + canvas.width + 1 && box.y + box.height <= canvas.y + canvas.height + 1);
}
async function shot(page, name) { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name) }); } }

test("1440: double-click and Shift+Enter drill, Escape/Back/button return with focus, no double-click zoom", { ...T, skip: unavailable }, async () => {
  const { ctx, page, errors } = await open(1440, 900, "/?demo=1&sb=coast");
  await node(page, "quest.light_beacon").waitFor();
  await shot(page, "studio-1440-quests.png");
  const handleSides = () => page.evaluate(() => [...new Set([...document.querySelectorAll(".react-flow__node .react-flow__handle")]
    .map(handle => `${handle.classList.contains("source") ? "source" : "target"}:${handle.dataset.handlepos}`))].sort());
  assert.deepEqual(await handleSides(), ["source:right", "target:left"], "quest web (LR) keeps left/right handles");

  // Double-click on a node that cannot drill: React Flow must not zoom.
  const before = await transform(page);
  await node(page, "quest.collect_shells").dblclick();
  await settle(page);
  assert.equal(await transform(page), before, "double-click must not zoom the graph");
  assert.equal(await sceneTitle(page), "Quest web");

  // Double-click drills into the dialogue and focuses its start node.
  await node(page, "quest.light_beacon").dblclick();
  await page.getByTestId("studio-graph-back").waitFor();
  assert.equal(await sceneTitle(page), "Dialogue");
  await page.waitForFunction(() => document.activeElement?.closest(".react-flow__node")?.getAttribute("data-id")?.startsWith("dlg.workshop"));
  await shot(page, "studio-1440-dialogue.png");
  // The dialogue drill-down lays out top-to-bottom, so edges enter at the top and leave at the bottom.
  assert.deepEqual(await handleSides(), ["source:bottom", "target:top"], "dialogue (TB) uses top/bottom handles");

  // Escape returns to the quest web (not out of Studio) and restores focus to the originating quest node.
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector("[data-testid=studio-graph-back]"));
  assert.equal(await sceneTitle(page), "Quest web");
  assert.ok(await page.getByTestId("studio-workspace").isVisible());
  assert.match(page.url(), /sb=coast/);
  await page.waitForFunction(() => document.activeElement?.closest(".react-flow__node")?.getAttribute("data-id") === "quest.light_beacon");

  // Shift+Enter drills; browser Back returns to the quest web inside Studio with focus restored.
  await node(page, "quest.light_beacon").focus();
  await page.keyboard.press("Shift+Enter");
  await page.getByTestId("studio-graph-back").waitFor();
  await page.waitForFunction(() => document.activeElement?.closest(".react-flow__node")?.getAttribute("data-id")?.startsWith("dlg.workshop"));
  await page.goBack();
  await page.waitForFunction(() => !document.querySelector("[data-testid=studio-graph-back]"));
  assert.ok(await page.getByTestId("studio-workspace").isVisible(), "Back must stay in Studio");
  await page.waitForFunction(() => document.activeElement?.closest(".react-flow__node")?.getAttribute("data-id") === "quest.light_beacon");

  // Forward re-enters the dialogue; the ← Quest web button returns too.
  await page.goForward();
  await page.getByTestId("studio-graph-back").waitFor();
  await page.getByTestId("studio-graph-back").click();
  await page.waitForFunction(() => !document.querySelector("[data-testid=studio-graph-back]"));
  await page.waitForFunction(() => document.activeElement?.closest(".react-flow__node")?.getAttribute("data-id") === "quest.light_beacon");
  assert.ok(await page.getByTestId("studio-workspace").isVisible());

  // A second Escape (quest web, no drawer) closes Studio as before.
  await page.keyboard.press("Escape");
  await page.getByTestId("studio-workspace").waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("1440: header Back from a drilled dialogue (cold link) leaves Studio in one press and strips the Studio query", { ...T, skip: unavailable }, async () => {
  const { ctx, page, errors } = await open(1440, 900, "/?demo=1&sb=coast");
  await node(page, "quest.light_beacon").dblclick();
  await page.getByTestId("studio-graph-back").waitFor();
  await page.getByTestId("sb-back").click();
  await page.getByTestId("studio-workspace").waitFor({ state: "detached" });
  await page.waitForTimeout(500);
  assert.equal(await page.getByTestId("studio-workspace").count(), 0, "Studio stays closed");
  assert.doesNotMatch(page.url(), /sb=|ws=storybook/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("1440: one tab stop per node, skip link to the card, full-title tooltip, cycle back-edge clears titles", { ...T, skip: unavailable }, async () => {
  const { ctx, page, errors } = await open(1440, 900, "/?demo=1&sb=coast");
  await node(page, "quest.repair_lens").waitFor();
  const stops = await page.locator(".studio-flow-canvas .react-flow__nodes").evaluate((root) => {
    const tabbable = [...root.querySelectorAll("button, a[href], input, select, textarea, [tabindex]")].filter((el) => el.tabIndex >= 0 && !el.disabled);
    return { tabbable: tabbable.length, nodes: root.querySelectorAll(".react-flow__node").length, badges: root.querySelectorAll("[data-testid=studio-finding-badge]").length };
  });
  assert.ok(stops.badges > 0, "fixture has badges");
  assert.equal(stops.tabbable, stops.nodes, JSON.stringify(stops));

  // Tab from one node lands on another node, never on its badge or the React Flow wrapper.
  const order = await page.locator(".react-flow__node").evaluateAll((els) => els.map((el) => el.dataset.id));
  for (let i = 0; i < order.length - 1; i++) {
    await node(page, order[i]).focus();
    await page.keyboard.press("Tab");
    assert.equal(await focusedNodeId(page), order[i + 1], `Tab from ${order[i]}`);
  }

  // F on a node with findings opens its drawer.
  const flagged = await page.getByTestId("studio-finding-badge").first().getAttribute("data-subject-id");
  await node(page, flagged).focus();
  await page.keyboard.press("f");
  await page.locator(".studio-drawer-toggle[aria-expanded=true]").waitFor();
  await page.waitForFunction(() => document.activeElement?.classList.contains("studio-finding"));
  await page.locator(".studio-drawer-toggle").click();

  // The skip link precedes the canvas, shows on focus and moves focus to the story card.
  const skip = page.getByTestId("studio-graph-skip");
  assert.ok(await skip.evaluate((el) => Boolean(el.compareDocumentPosition(document.querySelector(".studio-flow-canvas")) & Node.DOCUMENT_POSITION_FOLLOWING)));
  assert.ok((await skip.boundingBox()).width <= 1, "skip link hidden until focused");
  await skip.focus();
  assert.ok((await skip.boundingBox()).width > 20, "skip link visible on focus");
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "studio-card-title");

  // The tooltip names the full title.
  assert.match(await node(page, "quest.repair_lens").getAttribute("title"), /^Repair the Lens\n/);

  // The Repair ⇄ Calibrate cycle's back-edge never passes through a node title.
  const crossings = await page.evaluate(() => {
    const titles = [...document.querySelectorAll(".react-flow__node .studio-flow-node-main strong")].map((el) => ({ id: el.closest(".react-flow__node").dataset.id, r: el.getBoundingClientRect() }));
    const back = [...document.querySelectorAll(".react-flow__edge-studioBack path.react-flow__edge-path")];
    const hits = [];
    for (const path of back) {
      const ctm = path.getScreenCTM();
      const length = path.getTotalLength();
      for (let s = 0; s <= length; s += 2) {
        const p = path.getPointAtLength(s);
        const x = ctm.a * p.x + ctm.c * p.y + ctm.e, y = ctm.b * p.x + ctm.d * p.y + ctm.f;
        for (const { id, r } of titles) if (x > r.left && x < r.right && y > r.top && y < r.bottom) hits.push(id);
      }
    }
    return { back: back.length, hits: [...new Set(hits)] };
  });
  assert.ok(crossings.back >= 1, "cycle renders a back-edge");
  assert.deepEqual(crossings.hits, []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

for (const [width, height] of [[1440, 900], [1920, 1080]]) {
  test(`${width}x${height}: a badge opens the drawer in view with focus on its first finding and a scoped count`, { ...T, skip: unavailable }, async () => {
    const { ctx, page, errors } = await open(width, height, "/?demo=1&sb=coast");
    const badge = page.getByTestId("studio-finding-badge").first();
    await badge.waitFor();
    const subject = await badge.getAttribute("data-subject-id");
    await badge.click();
    await page.locator(".studio-drawer-toggle[aria-expanded=true]").waitFor();
    await page.waitForFunction(() => document.activeElement?.classList.contains("studio-finding"));
    const first = await page.evaluate(() => { const r = document.activeElement.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, h: innerHeight }; });
    assert.ok(first.top >= 0 && first.bottom <= first.h, JSON.stringify(first));
    const rows = await page.locator(".studio-finding").count();
    assert.equal(Number(await page.locator(".studio-drawer-toggle .sb-count").innerText()), rows, "toggle count follows the scope");
    assert.ok(await page.locator(".studio-finding").evaluateAll((els, id) => els.every((el) => el.dataset.findingSubject === id || el.dataset.findingSubject.startsWith(id + "#")), subject));
    await page.locator(".studio-card-findings").waitFor();
    if (width === 1440) await shot(page, "studio-1440-drawer.png");
    // Escape closes the drawer first, keeping Studio open.
    await page.keyboard.press("Escape");
    await page.locator(".studio-drawer-toggle[aria-expanded=false]").waitFor();
    assert.ok(await page.getByTestId("studio-workspace").isVisible());
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

test("1440: outline selection reveals an off-screen node at the current zoom; graph clicks keep the viewport", { ...T, skip: unavailable }, async () => {
  const { ctx, page, errors } = await open(1440, 900, "/?demo=1&sb=coast");
  await node(page, "quest.light_beacon").waitFor();
  for (let i = 0; i < 4; i++) await page.locator(".react-flow__controls-zoomin").click();
  await settle(page);
  const ids = await page.locator(".react-flow__node").evaluateAll((els) => els.map((el) => el.dataset.id).filter((id) => id.startsWith("quest.")));
  let hidden = "";
  for (const id of ids) if (!(await insideCanvas(page, node(page, id)))) { hidden = id; break; }
  assert.ok(hidden, "some quest node is off-screen after zooming in");
  const zoom = (await transform(page)).match(/scale\(([\d.]+)\)/)[1];
  const title = await node(page, hidden).locator("strong").innerText();
  await page.locator(".studio-outline-list").getByRole("button", { name: title, exact: true }).click();
  await settle(page);
  assert.ok(await insideCanvas(page, node(page, hidden)), `${hidden} revealed`);
  assert.equal((await transform(page)).match(/scale\(([\d.]+)\)/)[1], zoom, "reveal keeps the zoom");

  // A graph click selects without moving the viewport.
  const t = await transform(page);
  await node(page, hidden).click();
  await settle(page);
  assert.equal(await transform(page), t, "graph click keeps the viewport");
  assert.equal(await page.locator(`.react-flow__node[data-id="${hidden}"]`).evaluate((el) => el.classList.contains("selected")), true);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("1440: Fit view frames the whole 150-quest web", { ...T, skip: unavailable }, async () => {
  const { ctx, page, errors } = await open(1440, 900, "/?demo=1&sb=big");
  await node(page, "quest.s000").waitFor();
  await page.locator(".react-flow__controls-fitview").click();
  await settle(page);
  const all = await page.locator(".react-flow__node").count();
  assert.ok(all >= 150, String(all));
  const canvas = await page.getByTestId("studio-flow-canvas").boundingBox();
  const inside = await page.locator(".react-flow__node").evaluateAll((els, c) => els.filter((el) => {
    const r = el.getBoundingClientRect();
    return r.left >= c.x - 1 && r.top >= c.y - 1 && r.right <= c.x + c.width + 1 && r.bottom <= c.y + c.height + 1;
  }).length, canvas);
  assert.equal(inside, all, `Fit view shows ${inside} of ${all}`);
  assert.match(await node(page, "quest.s007").getAttribute("title"), /^Recover the drowned lighthouse keeper's journal 7\n/);
  await shot(page, "studio-1440-big-fit.png");
  assert.deepEqual(errors, []);
  await ctx.close();
});

// No cached registry and a Squad other than the landing one: the team switches under the takeover once the registry arrives
// (the navigation guard's case).
test("cold finding link (?squad=…&ws=storybook&node=…) opens Studio on that card and keeps the query", { ...T, skip: unavailable }, async () => {
  const { ctx, page, errors } = await open(1440, 900, "/?demo=1&squad=big&ws=storybook&node=quest.s007", { cached: false });
  await page.locator(".studio-card-title").filter({ hasText: "Recover the drowned lighthouse keeper's journal 7" }).waitFor();
  await page.waitForTimeout(1000);
  assert.ok(await page.getByTestId("studio-workspace").isVisible());
  assert.match(page.url(), /node=quest\.s007/);
  assert.ok(await insideCanvas(page, node(page, "quest.s007")), "the linked node is revealed in the graph");
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("390: name wraps, filters condensed, outline selection brings the card into view, no overflow", { ...T, skip: unavailable }, async () => {
  const { ctx, page, errors } = await open(390, 844, "/?demo=1&sb=coast");
  assert.equal(await page.getByTestId("studio-flow-canvas").count(), 0, "graph is desktop-only");
  const title = await page.locator(".sb-title h2").evaluate((el) => ({ fits: el.scrollWidth <= el.clientWidth, text: el.textContent }));
  assert.ok(title.fits && title.text.includes("Coastline Lighthouse Chronicles"), JSON.stringify(title));
  assert.equal(await page.locator("details.studio-filters").evaluate((el) => el.open), false, "filters start collapsed on phone");
  await shot(page, "studio-390-outline.png");
  await page.getByRole("button", { name: "Light the Beacon", exact: true }).click();
  await page.locator(".studio-card-title").filter({ hasText: "Light the Beacon" }).waitFor();
  await settle(page);
  const card = await page.locator("#studio-card-title").evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, h: innerHeight, focused: el === document.activeElement }; });
  assert.ok(card.top >= 0 && card.bottom <= card.h && card.focused, JSON.stringify(card));
  assert.equal(await page.locator(".sb-root").evaluate((el) => el.scrollWidth), 390);
  await shot(page, "studio-390-card.png");
  // Expanding filters works and an active facet shows its count.
  await page.locator("details.studio-filters > summary").click();
  assert.equal(await page.locator("details.studio-filters").evaluate((el) => el.open), true);
  const [index, value] = await page.locator(".studio-filter-grid select").evaluateAll((els) => {
    for (const [i, el] of els.entries()) { const v = [...el.options].map((o) => o.value).find(Boolean); if (v) return [i, v]; }
    return [-1, ""];
  });
  assert.ok(value, "fixture has a filter value");
  await page.locator(".studio-filter-grid select").nth(index).selectOption(value);
  assert.equal(await page.locator("details.studio-filters > summary .sb-count").innerText(), "1");
  assert.equal(await page.locator(".sb-root").evaluate((el) => el.scrollWidth), 390);
  assert.deepEqual(errors, []);
  await ctx.close();
});
