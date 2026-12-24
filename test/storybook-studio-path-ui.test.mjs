// B7 Studio Simulator + Flag ledger in a real browser (Chromium + Vite + the real Studio API), same harness as
// storybook-studio-graph-ui.test.mjs: the oil-gated choice shows its missing flag, a ledger preset unlocks it and
// the live value changes, Jump to lists exactly the `vs story path` steps (default lock and has_oil preset),
// Play this path walks the simulator, a ledger row highlights its setters/readers in the graph, an ambiguous
// start forces an explicit pick, and the panel is absent on a 390 px phone (outline, card and findings remain).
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
import { commandStory } from "../cli/story.mjs";

const fromRepo = (mod) => import(pathToFileURL(path.join(REPO_ROOT, mod)).href);
const T = { timeout: 180_000 };
const SHOTS = process.env.STUDIO_UI_SHOTS || "";
// Resolved at load time so `skip` really skips (and says why) when no browser is available.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const unavailable = browserSkipReason({ pw, exe });
let vite, browser, origin, temp, teams;
const repos = {};
const LIT = "quest.light_beacon#lit";

before(async () => {
  if (unavailable) return;
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-path-ui-"));
  teams = ["coast", "fork"].map((id) => {
    const repo = path.join(temp, id);
    execFileSync("git", ["init", "-q", repo]);
    fs.cpSync(path.join(REPO_ROOT, "test/fixtures/story/studio"), path.join(repo, "studio"), { recursive: true });
    if (id === "fork") {
      // No gameStart and a second un-entered dialogue: the start is ambiguous.
      const config = path.join(repo, "studio/studio.yaml");
      fs.writeFileSync(config, fs.readFileSync(config, "utf8").replace(/^gameStart:.*\n/m, ""));
      fs.writeFileSync(path.join(repo, "studio/narrative/dialogue/prologue.yaml"),
        "schemaVersion: 1\nid: dlg.prologue\nspeaker: npc.ada\nstart: start\nnodes:\n  start:\n    text: A storm rolls in.\n    end: true\n");
    }
    repos[id] = repo;
    return { id, name: id === "coast" ? "Coastline" : "Fork", color: "#67a5f8", studioEnabled: true, lanes: [], paths: [repo] };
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
    define: { __VS_APP_VERSION__: JSON.stringify("studio-path-ui") },
    server: { host: "127.0.0.1", port: 0, fs: { allow: [REPO_ROOT, fs.realpathSync(path.join(REPO_ROOT, "node_modules"))] } },
    plugins: [{ name: "studio-path-ui-api", configureServer(server) {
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

async function open(width, height, url, colorScheme = "dark") {
  const { getLocalToken } = await fromRepo("server/auth.mjs");
  const ctx = await browser.newContext({ extraHTTPHeaders: { "x-vibesquad-token": getLocalToken() }, viewport: { width, height }, colorScheme });
  await ctx.addInitScript(() => localStorage.setItem("vs.skin", "off"));
  await ctx.addInitScript((value) => localStorage.setItem("vibesquad.teams", JSON.stringify({ teams: value, revision: "qa" })), teams);
  ctx.setDefaultTimeout(15_000);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + url);
  await page.getByTestId("studio-workspace").getByRole("heading", { name: "Outline" }).waitFor();
  return { ctx, page, errors };
}
async function shot(page, name) { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name) }); } }
async function cliSteps(repo, ...args) {
  let stdout = "";
  await commandStory(["path", ...args], { cwd: repo, out: (value) => { stdout += value; }, err: () => {} });
  return stdout.trim().split("\n");
}
const listText = (locator) => locator.locator("li").allInnerTexts();
const cellIds = (row, id) => row.getByTestId(id).locator("li").allInnerTexts();
const cellRules = (row) => row.getByTestId("studio-ledger-findings").locator("li").evaluateAll((items) => items.map((item) => item.dataset.rule));
const lit = (page, id) => page.locator(`.react-flow__node[data-id="${id}"] [data-highlighted]`);

test("1440: locked choice names beacon.has_oil, presets unlock it, Jump to == vs story path, ledger highlights the graph", { ...T, skip: unavailable }, async () => {
  const { ctx, page, errors } = await open(1440, 900, "/?demo=1&sb=coast");
  const sim = page.getByTestId("studio-simulator");
  await sim.waitFor();
  await page.locator('.react-flow__node[data-id="quest.light_beacon"]').waitFor();
  assert.match(await sim.getByTestId("studio-sim-start").locator("option:checked").innerText(), /dlg\.arrival#start \(gameStart\)/);
  // M2: Start takes any dialogue, dialogue node or quest (the IDs `--from` takes), grouped.
  const start = sim.getByTestId("studio-sim-start");
  assert.deepEqual(await start.locator("optgroup").evaluateAll((groups) => groups.map((group) => group.label)), ["Dialogues", "Dialogue nodes", "Quests"]);
  const startIds = await start.locator("optgroup option").evaluateAll((options) => options.map((option) => option.value));
  for (const id of ["dlg.arrival", "dlg.workshop#start", "dlg.workshop#lit", "quest.light_beacon"]) assert.ok(startIds.includes(id), id);

  // M1: ledger columns type, default, set-by, read-by (IDs) and the findings on the flag or its set/read reference.
  const ledger = page.getByTestId("studio-ledger");
  assert.deepEqual(await ledger.locator("thead th").allInnerTexts(), ["Flag", "Type", "Default", "Preset", "Now", "Set by", "Read by", "Findings"]);
  const oilRow = page.locator('tr[data-flag="beacon.has_oil"]');
  assert.equal(await oilRow.getByTestId("studio-ledger-type").innerText(), "bool");
  assert.equal(await oilRow.getByTestId("studio-ledger-default").innerText(), "false");
  assert.deepEqual(await cellIds(oilRow, "studio-ledger-set-by"), []);
  assert.equal(await oilRow.getByTestId("studio-ledger-set-by").innerText(), "—");
  assert.deepEqual(await cellIds(oilRow, "studio-ledger-read-by"), ["dlg.workshop#start", "quest.light_beacon"]);
  assert.deepEqual(await cellRules(oilRow), ["NAR008", "NAR009"]);
  const benchRow = page.locator('tr[data-flag="beacon.inspected_bench"]');
  assert.deepEqual(await cellIds(benchRow, "studio-ledger-set-by"), ["dlg.workshop#start"]);
  assert.deepEqual(await cellIds(benchRow, "studio-ledger-read-by"), []);
  assert.deepEqual(await cellRules(benchRow), ["NAR007"]);
  assert.deepEqual(await cellRules(page.locator('tr[data-flag="beacon.tide_level"]')), []);
  // A set-by ID opens its card.
  await benchRow.getByTestId("studio-ledger-set-by").getByRole("button", { name: "dlg.workshop#start" }).click();
  await page.locator("#studio-card-title").waitFor();
  assert.match(await page.locator(".studio-card").innerText(), /dlg\.workshop#start|The lens is on the bench/);

  // Walk to the workshop: the oil-gated choice is locked and names the flag.
  await sim.getByRole("button", { name: "Take me to the workshop." }).click();
  await sim.getByText("The lens is on the bench.").waitFor();
  const light = sim.getByRole("button", { name: "Light the beacon." });
  assert.equal(await light.isDisabled(), true);
  const lockOf = (text) => sim.getByRole("listitem").filter({ has: page.getByRole("button", { name: text, exact: true }) }).getByTestId("studio-sim-lock");
  assert.equal(await lockOf("Light the beacon.").innerText(), "🔒 Needs beacon.has_oil = true (now false)");
  assert.equal(await lockOf("Complete Light the Beacon: lit").innerText(), "🔒 Needs beacon.has_oil = true (now false)");
  assert.ok(await sim.getByTestId("studio-sim-lock").filter({ hasText: "Missing target dlg.log#missing" }).count());

  // Jump to with defaults: the same blocker lines as `vs story path`.
  const cliLocked = await cliSteps(repos.coast, "--to", LIT);
  await sim.getByTestId("studio-sim-target").fill(LIT);
  await sim.getByRole("button", { name: "Find path" }).click();
  assert.deepEqual(await listText(sim.getByTestId("studio-sim-blockers")), cliLocked.slice(1).map((line) => line.replace(/^- /, "")));
  await sim.getByTestId("studio-sim-blockers").scrollIntoViewIfNeeded();
  await shot(page, "studio-1440-sim-locked.png");

  // Preset has_oil=true in the ledger: the walk restarts, the Jump to steps equal the CLI's, and Play walks them.
  const oil = page.locator('tr[data-flag="beacon.has_oil"]');
  await oil.getByLabel("Preset beacon.has_oil").selectOption("true");
  assert.equal(await oil.getByTestId("studio-ledger-now").innerText(), "true");
  const cli = await cliSteps(repos.coast, "--to", LIT, "--flags", "has_oil=true");
  const cliQualified = await cliSteps(repos.coast, "--to", LIT, "--flags", "beacon.has_oil=true");
  assert.deepEqual(cli, cliQualified);
  await sim.getByRole("button", { name: "Find path" }).click();
  const uiSteps = await listText(sim.getByTestId("studio-sim-steps"));
  assert.deepEqual(uiSteps, cli.slice(1, -1).map((line) => line.replace(/^\d+\. /, "")));
  assert.equal(await sim.getByTestId("studio-sim-needs").innerText(), cli.at(-1));
  await sim.getByTestId("studio-sim-steps").scrollIntoViewIfNeeded();
  await shot(page, "studio-1440-sim-path-found.png");
  await sim.getByRole("button", { name: "Play this path" }).click();
  await sim.getByText(`Done: ${LIT}`).waitFor();

  // Live flag values: the inspect choice sets inspected_bench.
  await sim.getByRole("button", { name: "Restart" }).click();
  await sim.getByRole("button", { name: "Take me to the workshop." }).click();
  assert.equal(await sim.getByRole("button", { name: "Light the beacon." }).isDisabled(), false);
  const bench = page.locator('tr[data-flag="beacon.inspected_bench"]');
  assert.equal(await bench.getByTestId("studio-ledger-now").innerText(), "false");
  await sim.getByRole("button", { name: "Inspect the lens." }).click();
  assert.equal(await bench.getByTestId("studio-ledger-now").innerText(), "true");
  assert.match(await bench.getByTestId("studio-ledger-now").getAttribute("class"), /is-changed/);

  // A bad preset is reported, not thrown.
  const tide = page.locator('tr[data-flag="beacon.tide_level"]');
  await tide.getByLabel("Preset beacon.tide_level").fill("1.5");
  await sim.getByText(/Flag beacon\.tide_level is int; "1\.5" is not a int value\./).first().waitFor();
  await tide.getByLabel("Preset beacon.tide_level").fill("");

  // H1: inspected_bench is only set on dlg.workshop#start; the quest web rolls it up to quest.light_beacon.
  // M3: the click scrolls the graph (above the ledger) back into view.
  await page.getByTestId("studio-ledger").scrollIntoViewIfNeeded();
  await page.mouse.wheel(0, 4000);
  const graphPanel = page.getByTestId("studio-graph-panel");
  const above = await graphPanel.boundingBox();
  assert.ok(above.y < 0, "graph top scrolled off before the ledger click " + JSON.stringify(above));
  await bench.getByRole("button", { name: "beacon.inspected_bench" }).click();
  await lit(page, "quest.light_beacon").waitFor();
  assert.equal(await lit(page, "quest.repair_lens").count(), 0);
  await page.waitForFunction(() => {
    const box = document.querySelector('[data-testid="studio-graph-panel"]').getBoundingClientRect();
    return box.top >= -1 && box.bottom <= window.innerHeight + 1;
  });
  const node = await page.locator('.react-flow__node[data-id="quest.light_beacon"]').boundingBox();
  const canvas = await page.getByTestId("studio-flow-canvas").boundingBox();
  assert.ok(node.x >= canvas.x && node.x + node.width <= canvas.x + canvas.width && node.y >= canvas.y && node.y + node.height <= canvas.y + canvas.height,
    "highlighted node in the canvas " + JSON.stringify({ node, canvas }));
  await bench.getByRole("button", { name: "beacon.inspected_bench" }).click();

  // Ledger row -> graph highlight: has_oil is read by quest.light_beacon (quest web).
  assert.equal(await page.locator('.react-flow__node[data-id="quest.light_beacon"] [data-highlighted]').count(), 0);
  await oil.getByRole("button", { name: "beacon.has_oil" }).click();
  await page.locator('.react-flow__node[data-id="quest.light_beacon"] [data-highlighted]').waitFor();
  assert.equal(await oil.getByRole("button", { name: "beacon.has_oil" }).getAttribute("aria-pressed"), "true");
  await shot(page, "studio-1440-sim-ledger.png");
  await oil.getByRole("button", { name: "beacon.has_oil" }).click();
  assert.equal(await page.locator('.react-flow__node[data-id="quest.light_beacon"] [data-highlighted]').count(), 0);
  assert.equal(await page.locator(".sb-root").evaluate((el) => el.scrollWidth), 1440);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("1440: an ambiguous start forces an explicit pick before the walk or Jump to", { ...T, skip: unavailable }, async () => {
  const { ctx, page, errors } = await open(1440, 900, "/?demo=1&sb=fork");
  const sim = page.getByTestId("studio-simulator");
  await sim.waitFor();
  const needed = sim.getByTestId("studio-sim-start-needed");
  assert.match(await needed.innerText(), /Several dialogues could start the game: dlg\.arrival#start, dlg\.prologue#start/);
  assert.equal(await sim.getByTestId("studio-sim-walk").count(), 0);
  await sim.getByTestId("studio-sim-target").fill(LIT);
  assert.equal(await sim.getByRole("button", { name: "Find path" }).isDisabled(), true);
  await shot(page, "studio-1440-sim-ambiguous.png");
  await sim.getByTestId("studio-sim-start").selectOption("dlg.arrival");
  assert.equal(await needed.count(), 0);
  await sim.getByText("The beacon has gone dark.").waitFor();
  const cli = await cliSteps(repos.fork, "--to", LIT, "--from", "dlg.arrival", "--flags", "has_oil=true");
  await page.locator('tr[data-flag="beacon.has_oil"]').getByLabel("Preset beacon.has_oil").selectOption("true");
  await sim.getByRole("button", { name: "Find path" }).click();
  assert.deepEqual(await listText(sim.getByTestId("studio-sim-steps")), cli.slice(1, -1).map((line) => line.replace(/^\d+\. /, "")));
  assert.match(cli[0], /\(from\)/);

  // M2: a dialogue node or a quest also works as the start, and Jump to matches `--from` with that ID.
  await sim.getByTestId("studio-sim-start").selectOption("dlg.workshop#start");
  await sim.getByText("The lens is on the bench.").waitFor();
  await sim.getByRole("button", { name: "Find path" }).click();
  const fromNode = await cliSteps(repos.fork, "--to", LIT, "--from", "dlg.workshop#start", "--flags", "has_oil=true");
  assert.deepEqual(await listText(sim.getByTestId("studio-sim-steps")), fromNode.slice(1, -1).map((line) => line.replace(/^\d+\. /, "")));
  await sim.getByTestId("studio-sim-start").selectOption("quest.light_beacon");
  await sim.getByText("Between conversations.").waitFor();
  await sim.getByRole("button", { name: "Find path" }).click();
  const fromQuest = await cliSteps(repos.fork, "--to", LIT, "--from", "quest.light_beacon", "--flags", "has_oil=true");
  assert.deepEqual(await listText(sim.getByTestId("studio-sim-steps")), fromQuest.slice(1, -1).map((line) => line.replace(/^\d+\. /, "")));
  // The auto start stays ambiguous: no "Game start" option, the pick is still required.
  assert.equal(await sim.getByTestId("studio-sim-start").locator('option[value=""]').innerText(), "Choose a start…");
  assert.match(await sim.getByTestId("studio-sim-start").locator('option[value="dlg.prologue"]').innerText(), /\(could start\)/);
  assert.match(await sim.getByTestId("studio-sim-start").locator('option[value="dlg.arrival#start"]').innerText(), /\(could start\)/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("1440 light theme: simulator, path and ledger stay legible", { ...T, skip: unavailable }, async () => {
  const { ctx, page, errors } = await open(1440, 900, "/?demo=1&sb=coast", "light");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light");
  const sim = page.getByTestId("studio-simulator");
  await sim.waitFor();
  await page.locator('tr[data-flag="beacon.has_oil"]').getByLabel("Preset beacon.has_oil").selectOption("true");
  await sim.getByTestId("studio-sim-target").fill(LIT);
  await sim.getByRole("button", { name: "Find path" }).click();
  await sim.getByTestId("studio-sim-steps").waitFor();
  await sim.scrollIntoViewIfNeeded();
  await shot(page, "studio-1440-light-sim.png");
  assert.equal(await page.locator(".sb-root").evaluate((el) => el.scrollWidth), 1440);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("390: no simulator or ledger on phone; outline, card and findings remain", { ...T, skip: unavailable }, async () => {
  const { ctx, page, errors } = await open(390, 844, "/?demo=1&sb=coast");
  await page.getByRole("heading", { name: "Story card" }).waitFor();
  await page.getByRole("button", { name: /^Findings/ }).waitFor();
  assert.equal(await page.getByTestId("studio-simulator").count(), 0);
  assert.equal(await page.getByTestId("studio-ledger").count(), 0);
  assert.equal(await page.locator(".sb-root").evaluate((el) => el.scrollWidth), 390);
  // L1: the outline fills the first screen, so card and findings get shortcuts above the fold.
  const jump = page.getByTestId("studio-phone-jump");
  const bar = await jump.boundingBox();
  assert.ok(bar && bar.y + bar.height <= 844, JSON.stringify(bar));
  await shot(page, "studio-390-no-sim.png");
  await jump.getByRole("button", { name: /^Go to findings \(\d+\)$/ }).click();
  await page.waitForFunction(() => { const box = document.querySelector(".studio-drawer").getBoundingClientRect(); return box.top >= -1 && box.top < 844; });
  await page.locator(".studio-finding").first().waitFor();
  await shot(page, "studio-390-findings-jump.png");
  await jump.getByRole("button", { name: "Go to story card" }).click();
  await page.waitForFunction(() => { const box = document.querySelector("#studio-card-title").getBoundingClientRect(); return box.top >= 0 && box.bottom <= 844; });
  assert.deepEqual(errors, []);
  await ctx.close();
});
