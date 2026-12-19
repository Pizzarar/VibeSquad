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

async function open(width, height, url) {
  const { getLocalToken } = await fromRepo("server/auth.mjs");
  const ctx = await browser.newContext({ extraHTTPHeaders: { "x-vibesquad-token": getLocalToken() }, viewport: { width, height }, colorScheme: "dark" });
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

test("1440: locked choice names beacon.has_oil, presets unlock it, Jump to == vs story path, ledger highlights the graph", { ...T, skip: unavailable }, async () => {
  const { ctx, page, errors } = await open(1440, 900, "/?demo=1&sb=coast");
  const sim = page.getByTestId("studio-simulator");
  await sim.waitFor();
  await page.locator('.react-flow__node[data-id="quest.light_beacon"]').waitFor();
  assert.match(await sim.getByTestId("studio-sim-start").locator("option:checked").innerText(), /dlg\.arrival#start \(gameStart\)/);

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
  await shot(page, "studio-390-no-sim.png");
  assert.deepEqual(errors, []);
  await ctx.close();
});
