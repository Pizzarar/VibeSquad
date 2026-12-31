// Browser test for sb-walk-and-fix: Story Map break visibility, inline data-backed break fixing,
// switch-to-review-copy draft preservation, Undo, Quests > Story arcs & Play order break badges,
// code-level "Send to lane", phone 44px touch targets, and dark/light screenshots.
// Synthetic "Harbor Watch" fixture ONLY — never references any private game data.
import "./setup/hermetic.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { authorFor } from "../server/storybook/author.mjs";
import { marksFor } from "../server/storybook/marks.mjs";
import { handleStorybookAuthorRoute, handleStorybookMarksRoute } from "../server/storybook/api.mjs";
import { REPO_ROOT, withStepTimeout, closeBrowser, findBrowser, resolvePlaywright, browserSkipReason } from "../scripts/ui-overlap/env.mjs";

const fromRepo = (mod) => import(pathToFileURL(path.join(REPO_ROOT, mod)).href);
const T = { timeout: 180_000 };
const SHOTS = process.env.SB_WALK_FIX_SHOTS || "";
const NOW = () => new Date("2026-12-26T12:00:00Z");

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const unavailable = browserSkipReason({ pw, exe });

const GIT_ENV = {
  GIT_AUTHOR_NAME: "demo",
  GIT_AUTHOR_EMAIL: "demo@example.com",
  GIT_COMMITTER_NAME: "demo",
  GIT_COMMITTER_EMAIL: "demo@example.com",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, ...GIT_ENV } }).trim();

const DEMO_FILES = {
  "data/traders.json": JSON.stringify({
    meta: {},
    traders: {
      broker: { display_name: "Broker", description: "Pier-side quartermaster.", level_0: true, sell_ratio: 0.5, static_stock: [], rotating_pool: [] },
      medic: { display_name: "Medic", description: "Harbor clinic lead.", level_0: true, sell_ratio: 0.5, static_stock: [], rotating_pool: [] },
    },
  }, null, 2) + "\n",
  "data/squad.json": JSON.stringify({
    meta: {},
    squad_seats: 2,
    members: [{ id: "lookout", callsign: "Lookout", name: "Lookout", bio: "Watches the fog line.", trait_text: "", key: "", size: 0, unlock: "" }],
  }, null, 2) + "\n",
  "data/items.json": JSON.stringify({
    meta: {},
    items: [
      { id: "brass_seal", name: "Brass Seal", category: "material", tier: 1, weight: 0.2, base_value: 20 },
      { id: "linen_roll", name: "Linen Roll", category: "medical", tier: 1, weight: 0.1, base_value: 8 },
      { id: "iron_bolt", name: "Iron Bolt", category: "material", tier: 1, weight: 0.3, base_value: 10 },
    ],
  }, null, 2) + "\n",
  "data/enemies.json": JSON.stringify({
    meta: {},
    enemies: {
      pier_rat: { name: "Pier Rat", hp: 40, attack: 6, defense: 1, xp: 20, loot: {} },
      fog_raider: { name: "Fog Raider", hp: 90, attack: 12, defense: 4, xp: 60, loot: {} },
    },
  }, null, 2) + "\n",
  "data/locations.json": JSON.stringify([
    {
      id: "old_quay",
      display_name: "Old Quay",
      threat_tier: "low",
      default_raid_seconds: 600,
      enemy_pool: [{ id: "pier_rat", tier: 1, min_time_seconds: 0, max_time_seconds: 600, weight: 1 }],
      boss: null,
    },
    {
      id: "fog_bell",
      display_name: "Fog Bell",
      threat_tier: "high",
      default_raid_seconds: 900,
      enemy_pool: [{ id: "fog_raider", tier: 2, min_time_seconds: 600, max_time_seconds: 1200, weight: 1 }],
      boss: null,
    },
  ], null, 2) + "\n",
  "data/rooms.json": JSON.stringify({
    meta: {},
    rooms: {
      bay_clinic: { display_name: "Bay Clinic", max_level: 3, upgrade_tiers: [] },
    },
  }, null, 2) + "\n",
  "data/skills.json": JSON.stringify({ meta: {}, skills: { seamanship: { xp: 0, max_level: 5 } }, mastery: {} }, null, 2) + "\n",
  "data/questlines.json": JSON.stringify({
    meta: {},
    questlines: {
      broker: {
        steps: [
          { id: "broker_1", title: "Lantern Parts", story: "Bring three brass seals from the jetty.", task: { type: "deliver", item_id: "lost_crate", qty: 3 }, rep: 0.05 },
          { id: "broker_2", title: "Quay Sweep", story: "Clear fog raiders on the old quay.", task: { type: "kill", enemy_id: "fog_raider", location: "old_quay", qty: 4 }, rep: 0.1 },
          { id: "broker_3", title: "Evening Ledger", story: "Extract safely from the fog bell.", task: { type: "extract", location: "fog_bell", qty: 1 }, rep: 0.15 },
        ],
      },
      medic: {
        steps: [
          { id: "medic_1", title: "Clinic Expansion", story: "Build up the bay clinic.", task: { type: "reach", room: "bay_clinic", level: 6 }, rep: 0.05 },
        ],
      },
    },
  }, null, 2) + "\n",
  "data/trader_relations.json": JSON.stringify({
    meta: {},
    traders: {
      broker: { rivals: ["medic"], lines: { greeting: "Keep your boots dry." } },
      medic: { rivals: ["broker"], lines: { greeting: "Hold still a second." } },
    },
  }, null, 2) + "\n",
  "docs/review/text_review.csv":
    "﻿group,source,file,line,data_path,id,current_text,where_seen,length_budget,tags,confidence,appendix,owner_rewrite,status,speaker,owner_note,reviewed_hash\n" +
    'Trader questlines,data,data/questlines.json,1,"[""questlines"", ""broker"", ""steps"", 0, ""story""]",broker_1,Bring three brass seals from the jetty.,quests,,,verify,,,DRAFT,Broker,,\n',
};

function buildSnapshot(dataRoot, { ref = "origin/main", sha, availableRefs = ["origin/main"] }) {
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(dataRoot, rel), "utf8"));
  const tradersDoc = readJson("data/traders.json").traders;
  const qlDoc = readJson("data/questlines.json").questlines;
  const itemsList = readJson("data/items.json").items;
  const enemiesMap = readJson("data/enemies.json").enemies;
  const locsList = readJson("data/locations.json");
  const roomsMap = readJson("data/rooms.json").rooms;
  const skillsMap = readJson("data/skills.json").skills;

  const entities = [];
  const findings = [];
  const arcs = [];
  const playOrder = [];
  const itemIds = new Set(itemsList.map((i) => i.id));
  const enemyIds = new Set(Object.keys(enemiesMap));
  const locMap = new Map(locsList.map((l) => [l.id, l]));
  const roomMap = new Map(Object.entries(roomsMap));

  for (const it of itemsList) {
    entities.push({ id: it.id, kind: "item", display: it.name, aliases: [], source: { path: "data/items.json", line: 1 }, links: [], production: null, data: it });
  }
  for (const [id, en] of Object.entries(enemiesMap)) {
    entities.push({ id, kind: "enemy", display: en.name, aliases: [], source: { path: "data/enemies.json", line: 1 }, links: [], production: null, data: en });
  }
  for (const l of locsList) {
    entities.push({
      id: l.id,
      kind: "location",
      display: l.display_name,
      aliases: [],
      source: { path: "data/locations.json", line: 1 },
      links: (l.enemy_pool ?? []).map((p) => ({ rel: "spawns", kind: "enemy", id: p.id })),
      production: null,
      data: l,
    });
  }
  for (const [id, r] of Object.entries(roomsMap)) {
    entities.push({ id, kind: "room", display: r.display_name, aliases: [], source: { path: "data/rooms.json", line: 1 }, links: [], production: null, data: r });
  }
  for (const [id, s] of Object.entries(skillsMap)) {
    entities.push({ id, kind: "skill", display: id, aliases: [], source: { path: "data/skills.json", line: 1 }, links: [], production: null, data: s });
  }

  let pos = 1;
  for (const [tid, t] of Object.entries(tradersDoc)) {
    entities.push({ id: tid, kind: "trader", display: t.display_name, aliases: [], source: { path: "data/traders.json", line: 1 }, links: [], production: "draft", data: t });
    const steps = [];
    (qlDoc[tid]?.steps ?? []).forEach((s, i) => {
      const task = s.task ?? {};
      const links = [{ rel: "trader", kind: "trader", id: tid }];
      if (task.item_id) links.push({ rel: "wants_item", kind: "item", id: task.item_id });
      if (task.enemy_id) links.push({ rel: "targets_enemy", kind: "enemy", id: task.enemy_id });
      if (task.location) links.push({ rel: "at_location", kind: "location", id: task.location });
      if (task.room) links.push({ rel: "needs_room", kind: "room", id: task.room });
      const ent = {
        id: s.id,
        kind: "quest_step",
        display: s.title,
        aliases: [],
        source: { path: "data/questlines.json", line: i + 1 },
        links,
        production: "draft",
        data: { trader: tid, index: i + 1, title: s.title, story: s.story, task, rep: s.rep ?? 0.05 },
      };
      entities.push(ent);
      const lineId = `q:${s.id}:story`;
      entities.push({
        id: lineId,
        kind: "line",
        display: s.story,
        aliases: [],
        source: { path: "data/questlines.json", line: i + 1 },
        links: [{ rel: "spoken_by", kind: "trader", id: tid }, { rel: "in_step", kind: "quest_step", id: s.id }],
        production: "draft",
        data: { origin: "questline", text: s.story, current_text: s.story, status: "DRAFT" },
      });
      steps.push({ id: s.id, index: i + 1, task: task.type ?? null, stage: i, gates: [], rep_after: 0.05 * (i + 1), lines: [{ id: lineId, field: "story" }], basis: [] });
      playOrder.push({ pos: pos++, kind: "quest_step", id: s.id, label: s.title, trader: tid, stage: i, gates: [], basis: [] });

      // Real-shape findings matching structural.mjs
      if (task.type === "deliver" && task.item_id && !itemIds.has(task.item_id)) {
        findings.push({ check: "#1", severity: "error", entityRef: { kind: "quest_step", id: s.id }, msg: `quest_step ${s.id}: wants_item -> item "${task.item_id}" does not exist`, source: ent.source });
      }
      if (task.type === "kill" && task.enemy_id && enemyIds.has(task.enemy_id) && task.location && locMap.has(task.location)) {
        const loc = locMap.get(task.location);
        const spawns = (loc.enemy_pool ?? []).some((p) => p.id === task.enemy_id);
        if (!spawns) {
          const where = locsList.filter((l) => (l.enemy_pool ?? []).some((p) => p.id === task.enemy_id)).map((l) => l.id);
          findings.push({ check: "#2", severity: "warn", entityRef: { kind: "quest_step", id: s.id }, msg: `${s.id}: kills ${task.enemy_id} at ${task.location}, but ${task.enemy_id} never spawns there (spawns at: ${where.join(", ")})`, source: ent.source });
        }
      }
      if (task.type === "reach" && task.room && roomMap.has(task.room)) {
        const cap = roomMap.get(task.room).max_level;
        if (Number.isFinite(cap) && Number(task.level) > cap) {
          findings.push({ check: "#5", severity: "warn", entityRef: { kind: "quest_step", id: s.id }, msg: `${s.id}: reach ${task.room} level ${task.level}, but the room caps at level ${cap}`, source: ent.source });
        }
      }
    });
    arcs.push({ trader: tid, display: t.display_name, level_0: true, steps, chain_rep: 0.3, reactions: [] });
  }

  // Add one code-level finding (#5 spawn window) + one #19 lore vs roster mismatch + one #3 doc drift
  findings.push({ check: "#5", severity: "info", entityRef: { kind: "quest_step", id: "broker_3" }, msg: "broker_3: kill fog_raider x1 cannot happen in a default-length raid (fog_bell 900-1200s vs default raid 600s); needs an extended raid", source: { path: "data/questlines.json", line: 3 } });
  const quay = locMap.get("old_quay");
  if (quay && !(quay.enemy_pool ?? []).some((p) => p.id === "fog_raider")) {
    findings.push({ check: "#19", severity: "warn", entityRef: { kind: "location", id: "old_quay" }, msg: "Old Quay: vibe text names `fog_raider` (Fog Raider), but roster is [pier_rat]", source: { path: "docs/PLAN_MAP_VIBES.md", line: 4 } });
  }
  findings.push({ check: "#3", severity: "warn", entityRef: null, msg: "Old Quay: PLAN_MAP_VIBES lists `fog_raider` but the data does not spawn it at old_quay", source: { path: "docs/PLAN_MAP_VIBES.md", line: 4 } });

  return {
    schemaVersion: 1,
    project: "demo",
    ref,
    sha,
    defaultRef: "origin/main",
    availableRefs,
    generatedAt: new Date().toISOString(),
    commitDate: new Date().toISOString(),
    entities,
    findings,
    warnings: [],
    arc: { arcs, playOrder, gaps: [], notDerivable: [], tiedStages: [] },
  };
}

let vite, browser, baseUrl, tmpRoot, repoPath, wtRoot, wtPath, savedHome, savedIgnore, savedTeamsFile;
let refreshGate = null;
const projectId = "efi";
const authorBranch = "storybook/review-2026-12-26";

const TEST_TMP = process.env.VS_TEST_TMPDIR || path.join(os.homedir(), ".cache", "vs-test-tmp", "hub686");

let teams = [];

async function startHarness() {
  fs.mkdirSync(TEST_TMP, { recursive: true });
  tmpRoot = fs.mkdtempSync(path.join(TEST_TMP, "sb-walk-fix-"));
  const origin = path.join(tmpRoot, "origin");
  repoPath = path.join(tmpRoot, "clone");
  wtRoot = path.join(tmpRoot, "wt");
  wtPath = path.join(wtRoot, "storybook-review-2026-12-26");
  const vsHome = path.join(tmpRoot, "vs-home");
  fs.mkdirSync(origin);
  fs.mkdirSync(vsHome, { recursive: true });
  git(origin, "init", "-q", "-b", "main");
  for (const [rel, body] of Object.entries(DEMO_FILES)) {
    const full = path.join(origin, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, "utf8");
  }
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "initial harbor watch fixture");
  git(tmpRoot, "clone", "-q", origin, repoPath);

  savedHome = process.env.VIBESQUAD_HOME;
  savedIgnore = process.env.VIBESQUAD_IGNORE_HOME_TEAMS;
  savedTeamsFile = process.env.VIBESQUAD_TEAMS_FILE;
  process.env.VIBESQUAD_HOME = vsHome;
  process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
  const { getLocalToken } = await fromRepo("server/auth.mjs");
  getLocalToken();

  teams = [{ id: projectId, name: "Harbor Watch", color: "#5ea2ff", studioEnabled: false, lanes: [], paths: [repoPath] }];
  const teamsFile = path.join(tmpRoot, "teams.json");
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  fs.writeFileSync(teamsFile, JSON.stringify({ teams }));

  const authorOpts = {
    now: NOW,
    managedPath: (_repo, branch) => path.join(wtRoot, branch.replace(/[^a-z0-9._-]+/gi, "-")),
    allowedGitRoots: [tmpRoot],
  };
  const projectDeps = {
    caller: { kind: "owner" },
    teams,
    resolvePath: (p) => (p === repoPath ? repoPath : null),
    rootDir: tmpRoot,
    allowedGitRoots: [tmpRoot],
    resolveProject: () => ({ id: projectId, name: "Harbor Watch", repoPath }),
    authorFor: (r, opts) => authorFor(r, { ...opts, ...authorOpts }),
    marksFor: (r, opts) => marksFor(r, { ...opts, ...authorOpts, autoCommitMs: 0 }),
  };

  const { createServer } = await fromRepo("node_modules/vite/dist/node/index.js");
  vite = await createServer({
    configFile: false,
    root: REPO_ROOT,
    cacheDir: path.join(tmpRoot, "vite-cache"),
    logLevel: "silent",
    define: { __VS_APP_VERSION__: JSON.stringify("sb-walk-fix-browser") },
    server: { port: 0, strictPort: false, host: "127.0.0.1", fs: { allow: [REPO_ROOT, fs.realpathSync(path.join(REPO_ROOT, "node_modules"))] } },
    plugins: [{
      name: "sb-walk-fix-mock-api",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const urlPath = (req.url || "").split("?")[0];
          const q = new URL(req.url || "/", "http://127.0.0.1").searchParams;
          const sendJson = (status, body) => {
            res.statusCode = status;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(body));
          };
          if (urlPath === "/api/storybook/efi/author") {
            if (handleStorybookAuthorRoute(req, res, projectDeps)) return;
          }
          if (urlPath.startsWith("/api/storybook/efi/marks")) {
            if (handleStorybookMarksRoute(req, res, projectDeps)) return;
          }
          if (urlPath === "/api/teams") return sendJson(200, { teams, revision: "demo" });
          if (urlPath === "/__vibesquad/health") return sendJson(200, { ok: true, role: "owner", lanEnabled: false, exposedIps: [] });
          if (urlPath === "/__vibesquad/decisions") return sendJson(200, { ok: true, items: [] });
          if (urlPath === "/__vibesquad/proposals/stages") return sendJson(200, { ok: true, stages: {} });
          if (urlPath === "/__vibesquad/proposals/find") return sendJson(200, { ok: true, items: [] });
          if (urlPath === "/__vibesquad/leave") return sendJson(200, { ok: true, projects: [{ id: projectId, keepBuilding: false }] });
          if (urlPath.startsWith("/__vibesquad/scheduler/")) return sendJson(200, { ok: true, projects: { [projectId]: { project: projectId, held: false, waveNumber: 1 } }, work: [], events: [], pending: {} });
          if (urlPath === "/api/storybook/efi/changes") return sendJson(200, { first: true, from: null, to: { sha: "01234567", total: 0 }, counts: { new: 0, changed: 0, gone: 0 }, new: [], changed: [], gone: [] });
          if (urlPath === "/api/storybook/efi/suggestions") return sendJson(200, { exists: false, suggestions: [], dismissed: [] });
          if (urlPath === "/api/storybook/efi" && req.method === "HEAD") { res.statusCode = 200; return res.end(); }
          if (urlPath === "/api/storybook/efi") {
            const ref = q.get("ref") || "origin/main";
            const reviewExists = fs.existsSync(wtPath);
            const refs = reviewExists ? ["origin/main", authorBranch] : ["origin/main"];
            const dataRoot = ref === authorBranch && reviewExists ? wtPath : repoPath;
            const sha = ref === authorBranch && reviewExists ? git(wtPath, "rev-parse", "HEAD") : git(repoPath, "rev-parse", "HEAD");
            return sendJson(200, buildSnapshot(dataRoot, { ref, sha, availableRefs: refs }));
          }
          if (urlPath === "/api/storybook/efi/refresh" && req.method === "POST") {
            const ref = q.get("ref") || "origin/main";
            const respond = () => {
              const reviewExists = fs.existsSync(wtPath);
              const refs = reviewExists ? ["origin/main", authorBranch] : ["origin/main"];
              const dataRoot = ref === authorBranch && reviewExists ? wtPath : repoPath;
              const sha = ref === authorBranch && reviewExists ? git(wtPath, "rev-parse", "HEAD") : git(repoPath, "rev-parse", "HEAD");
              sendJson(200, { ...buildSnapshot(dataRoot, { ref, sha, availableRefs: refs }), fetched: true, nextFetchAt: null });
            };
            if (refreshGate) {
              const gate = refreshGate;
              gate.started?.();
              void gate.promise.then(respond);
              return;
            }
            return respond();
          }
          if (urlPath.startsWith("/api/")) return sendJson(200, {});
          next();
        });
      },
    }],
  });
  await vite.listen();
  const addr = vite.httpServer.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
}

async function openStorybook(page, { theme = "dark", mobile = false } = {}) {
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.addInitScript(({ th, ts }) => {
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.theme", th);
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": th }));
    localStorage.setItem("vs.sb.guide.dismissed", "1");
    localStorage.setItem("vibesquad.teams", JSON.stringify({ teams: ts, revision: "demo" }));
    window.EventSource = class {
      constructor() {
        setTimeout(() => {
          this.onopen && this.onopen();
          this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
          this.onmessage({ data: JSON.stringify({ kind: "roster", agents: [] }) });
        }, 0);
      }
      close() {}
    };
  }, { th: theme, ts: teams });
  await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
  try {
    if (mobile) {
      await page.getByTestId("phone-cockpit").waitFor({ timeout: 20_000 });
      await page.getByTestId("phone-more").click();
      await page.getByTestId("phone-storybook-btn").click();
    } else {
      await page.locator(`[data-rail-project="${projectId}"]`).waitFor({ timeout: 20_000 });
      await page.locator(`[data-rail-project="${projectId}"]`).click();
      const tab = page.locator("#station-tab-storybook");
      await tab.waitFor({ timeout: 10_000 });
      await tab.click();
    }
    await page.getByTestId("sb-mock-map").waitFor({ timeout: 20_000 });
    await page.evaluate(() => document.fonts.ready);
  } catch (err) {
    const bodyTxt = await page.evaluate(() => document.body.innerText.slice(0, 600)).catch(() => "");
    throw new Error(`${err.message}\npageErrors=${JSON.stringify(pageErrors)}\nbody=${bodyTxt}`);
  }
}

before(async () => {
  if (unavailable) return;
  await startHarness();
  browser = await withStepTimeout("chromium.launch", pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"] }), 50_000);
}, T);

after(async () => {
  await closeBrowser(browser);
  vite?.httpServer?.closeAllConnections?.();
  await vite?.close();
  if (savedHome === undefined) delete process.env.VIBESQUAD_HOME;
  else process.env.VIBESQUAD_HOME = savedHome;
  if (savedIgnore === undefined) delete process.env.VIBESQUAD_IGNORE_HOME_TEAMS;
  else process.env.VIBESQUAD_IGNORE_HOME_TEAMS = savedIgnore;
  if (savedTeamsFile === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
  else process.env.VIBESQUAD_TEAMS_FILE = savedTeamsFile;
  if (tmpRoot && fs.existsSync(tmpRoot)) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name), fullPage: false });
}

test("sb-walk-and-fix desktop 1280: all breaks available, fix inline, switch preserves pick, undo, badges", { skip: unavailable || false, ...T }, async () => {
  const { getLocalToken } = await fromRepo("server/auth.mjs");
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, extraHTTPHeaders: { "x-vibesquad-token": getLocalToken() } });
  const page = await ctx.newPage();
  const mainHeadBefore = git(repoPath, "rev-parse", "HEAD");
  const mainQlBefore = fs.readFileSync(path.join(repoPath, "data/questlines.json"), "utf8");
  try {
    await withStepTimeout("open desktop dark", (async () => {
      await openStorybook(page, { theme: "dark" });

      // All six breaks render, with the fixable group open by default.
      const rows = page.getByTestId("sb-mock-break-row");
      assert.equal(await rows.count(), 6, "all breaks must render in the Story Map rail");
      assert.equal(await page.getByTestId("sb-break-group-fixable").locator('[data-testid="sb-mock-break-row"]').count(), 4);
      assert.equal(await page.getByTestId("sb-break-group-code").locator('[data-testid="sb-mock-break-row"]').count(), 1);
      assert.equal(await page.getByTestId("sb-break-group-other").locator('[data-testid="sb-mock-break-row"]').count(), 1);

      // Open inline Fix it on the dangling item break (#1 on broker_1)
      const firstRow = rows.nth(0);
      await firstRow.getByTestId("sb-mock-fix-btn").click();
      const form = page.getByTestId("sb-break-fix-form");
      await form.waitFor();
      assert.match(await form.getByTestId("sb-break-fix-current").textContent() || "", /lost_crate/);
      await form.getByTestId("sb-break-fix-select").selectOption("iron_bolt");
      await shot(page, "desktop-dark-fix-form.png");

      // Save creates review copy and writes fix on review branch ONLY
      const authorRespPromise = page.waitForResponse((r) => r.url().includes("/api/storybook/efi/author"));
      await form.getByTestId("sb-break-fix-save").click();
      const authorResp = await authorRespPromise;
      const authorBody = await authorResp.text();
      assert.equal(authorResp.status(), 200, `author POST failed: ${authorResp.status()} ${authorBody}`);
      const resBanner = page.getByTestId("sb-break-fix-result");
      await resBanner.waitFor({ timeout: 10_000 });
      assert.match(await resBanner.textContent() || "", /Problem is gone/i);
      assert.equal(await page.getByTestId("sb-mock-break-row").count(), 5, "fixed break disappears after re-check");
      assert.equal(git(repoPath, "rev-parse", "HEAD"), mainHeadBefore, "game checkout untouched");
      assert.equal(fs.readFileSync(path.join(repoPath, "data/questlines.json"), "utf8"), mainQlBefore);
      await shot(page, "desktop-dark-fixed-result.png");

      // B8: at 1280px wide, version picker and break count must both be fully visible and unclipped.
      const barCheck = await page.evaluate(() => {
        const bar = document.querySelector(".sb-mock-subbar");
        const ref = document.querySelector(".sb-mock-ref-select");
        const sum = document.querySelector(".sb-mock-summary");
        if (!bar || !ref || !sum) return { ok: false, reason: "missing subbar elements" };
        const br = bar.getBoundingClientRect();
        const rr = ref.getBoundingClientRect();
        const sr = sum.getBoundingClientRect();
        return {
          ok: rr.right <= br.right + 2 && sr.right <= br.right + 2 && sum.scrollWidth <= sum.clientWidth + 1,
          brRight: br.right,
          refRight: rr.right,
          sumRight: sr.right,
          sumScrollW: sum.scrollWidth,
          sumClientW: sum.clientWidth,
        };
      });
      assert.equal(barCheck.ok, true, `1280px subbar clipped version picker or break count: ${JSON.stringify(barCheck)}`);

      // B1 + B6: blocked Undo shows role="alert" error with Refresh button and re-enables Undo.
      let blockOnce = true;
      await page.route("**/api/storybook/efi/author", async (route) => {
        const req = route.request();
        if (blockOnce && req.method() === "POST" && req.postData()?.includes('"undo"')) {
          blockOnce = false;
          await route.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({ error: "Something else changed this file. Press Refresh, then try again." }),
          });
          return;
        }
        await route.continue();
      });
      await page.getByTestId("sb-break-fix-undo").click();
      const undoAlert = resBanner.getByRole("alert");
      await undoAlert.waitFor({ timeout: 5_000 });
      assert.match(await undoAlert.textContent() || "", /Something else changed this file\. Press Refresh, then try again\./);
      assert.equal(await resBanner.getByTestId("sb-break-fix-refresh").isVisible(), true, "Refresh button shown on blocked Undo");
      assert.equal(await page.getByTestId("sb-break-fix-undo").isDisabled(), false, "Undo button re-enabled after error");
      await page.unroute("**/api/storybook/efi/author");

      // Undo reverts the fix and break returns!
      await page.getByTestId("sb-break-fix-undo").click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="sb-mock-break-row"]').length === 6, { timeout: 10_000 });

      // Test switch-to-review-copy preserves picked value:
      // Switch dropdown back to game branch (origin/main), open Fix it, pick "iron_bolt", click Save
      await page.getByTestId("sb-mock-ref-select").selectOption("origin/main");
      await page.waitForFunction(() => document.querySelector('[data-testid="sb-mock-ref-select"]')?.value === "origin/main");
      await page.getByTestId("sb-mock-break-row").nth(0).getByTestId("sb-mock-fix-btn").click();
      const form2 = page.getByTestId("sb-break-fix-form");
      await form2.getByTestId("sb-break-fix-select").selectOption("iron_bolt");
      await form2.getByTestId("sb-break-fix-save").click();
      const notice = await page.getByTestId("sb-mock-notice").textContent();
      assert.match(notice || "", /Switched to your review copy.*Your text is still here\./);
      assert.equal(await form2.getByTestId("sb-break-fix-select").inputValue(), "iron_bolt", "picked value must survive switch to review copy");
      // Second save now commits on the review copy
      await form2.getByTestId("sb-break-fix-save").click();
      await page.getByTestId("sb-break-fix-result").waitFor({ timeout: 10_000 });
      assert.equal(await page.getByTestId("sb-mock-break-row").count(), 5);

      // Code break shows plain reason + Send to lane (no edit form)
      const codeGroup = page.getByTestId("sb-break-group-code");
      await codeGroup.locator("summary").click();
      const codeRow = codeGroup.getByTestId("sb-mock-break-row").first();
      await codeRow.getByTestId("sb-mock-fix-btn").click();
      await page.getByTestId("sb-break-code-panel").waitFor();
      assert.ok((await page.getByTestId("sb-break-code-reason").textContent() || "").length > 10);
      await page.getByTestId("sb-break-send-lane").waitFor();

      // Light mode desktop screenshot with open Quests > Story arcs break badges
      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
      await page.getByTestId("sb-mock-views-btn").click();
      await page.getByTestId("sb-mock-view-quests").click();
      await page.getByTestId("sb-arcs").waitFor();
      const badBadge = page.getByTestId("sb-arc-break-badge-broker_2");
      await badBadge.waitFor();
      await badBadge.click();
      await page.getByTestId("sb-break-drawer-step:broker_2").waitFor();
      await shot(page, "desktop-light-arcs-badge.png");

      // Fix broker_2 directly inside Story arcs drawer!
      await page.getByTestId("sb-break-drawer-step:broker_2").getByTestId("sb-break-fix-save").click();
      await page.waitForFunction(() => !document.querySelector('[data-testid="sb-arc-break-badge-broker_2"]'), { timeout: 10_000 });

      // Play order also shows break badge on remaining broken step (medic_1)
      await page.getByRole("tab", { name: "Play order" }).click();
      await page.getByTestId("sb-play-order").waitFor();
      await page.getByTestId("sb-order-break-badge-medic_1").click();
      await page.getByTestId("sb-break-drawer-order:medic_1").waitFor();
      await shot(page, "desktop-light-play-order-badge.png");
      // Undo broker_2 fix so subsequent tests start cleanly or keep test order deterministic
      // Verify Requirement 7: Refresh then edit mid-refresh never leaves Refresh stuck on "Refreshing…"
      await page.getByTestId("sb-mock-to-map").click();
      await page.getByTestId("sb-mock-map").waitFor();
      let releaseRefresh;
      let markStarted;
      const started = new Promise((r) => { markStarted = r; });
      refreshGate = { started: markStarted, promise: new Promise((r) => { releaseRefresh = r; }) };
      try {
        const refreshBtn = page.getByTestId("sb-refresh");
        await refreshBtn.click();
        await started;
        assert.match(await refreshBtn.textContent() || "", /Refreshing…/);
        assert.equal(await refreshBtn.isDisabled(), true);

        // Save an inline fix while refresh is in flight (syncAfterAuthor increments seq, superseding refresh)
        const medicRow = page.getByTestId("sb-mock-break-row").filter({ hasText: "Clinic Expansion" }).first();
        await medicRow.getByTestId("sb-mock-fix-btn").click();
        const medicForm = page.getByTestId("sb-break-fix-form");
        await medicForm.waitFor();
        await medicForm.getByTestId("sb-break-fix-input").fill("2");
        await medicForm.getByTestId("sb-break-fix-save").click();
        await page.getByTestId("sb-break-fix-result").waitFor({ timeout: 10_000 });

        // Now release the superseded refresh and assert Refresh clears its busy state!
        releaseRefresh();
        await page.waitForFunction(() => {
          const btn = document.querySelector('[data-testid="sb-refresh"]');
          return btn && !btn.disabled && /Refresh$/.test((btn.textContent || "").trim());
        }, { timeout: 10_000 });
      } finally {
        releaseRefresh?.();
        refreshGate = null;
      }
    })(), 90_000);
  } finally {
    await ctx.close();
  }
});

test("sb-walk-and-fix phone 390: dark & light, 44px touch targets, fix inline without overflow", { skip: unavailable || false, ...T }, async () => {
  const { getLocalToken } = await fromRepo("server/auth.mjs");
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, extraHTTPHeaders: { "x-vibesquad-token": getLocalToken() } });
  const page = await ctx.newPage();
  try {
    await withStepTimeout("phone dark and light", (async () => {
      await openStorybook(page, { theme: "dark", mobile: true });
      const fixBtn = page.getByTestId("sb-mock-break-row").first().getByTestId("sb-mock-fix-btn");
      await fixBtn.click();
      await page.getByTestId("sb-break-fix-form").waitFor();

      // 44px phone touch target checks
      for (const tid of ["sb-break-fix-select", "sb-break-fix-save", "sb-break-fix-cancel"]) {
        const box = await page.getByTestId(tid).boundingBox();
        assert.ok(box && box.height >= 44, `${tid} height must be >= 44px on phone (got ${box?.height})`);
      }
      const overflowDark = await page.evaluate(() => {
        const root = document.querySelector(".sb-root");
        return {
          doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          root: root ? root.scrollWidth - root.clientWidth : 0,
        };
      });
      assert.ok(overflowDark.doc <= 2, `unexpected document overflow on 390px dark: ${overflowDark.doc}`);
      assert.ok(overflowDark.root <= 2, `unexpected .sb-root overflow on 390px dark: ${overflowDark.root}`);
      const subbarCheck = await page.evaluate(() => {
        const bar = document.querySelector(".sb-mock-subbar");
        const left = document.querySelector(".sb-mock-subbar-left");
        const right = document.querySelector(".sb-mock-subbar-right");
        if (!bar || !left || !right) return { ok: false, reason: "missing subbar" };
        const br = bar.getBoundingClientRect();
        const lr = left.getBoundingClientRect();
        const rr = right.getBoundingClientRect();
        const overlap = lr.left < rr.right - 1 && lr.right > rr.left + 1 && lr.top < rr.bottom - 1 && lr.bottom > rr.top + 1;
        return { ok: !overlap && rr.right <= br.right + 2 && lr.right <= br.right + 2, overlap, br: br.toJSON(), lr: lr.toJSON(), rr: rr.toJSON() };
      });
      assert.equal(subbarCheck.ok, true, `subbar overlap/clip on 390px: ${JSON.stringify(subbarCheck)}`);
      await shot(page, "phone-dark-fix-form.png");

      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
      await shot(page, "phone-light-fix-form.png");

      // Check Story arcs badge height on phone (notice medic_1 was fixed in desktop test if shared repo — reload fresh)
      await page.getByTestId("sb-mock-views-btn").click();
      await page.getByTestId("sb-mock-view-quests").click();
      await page.getByTestId("sb-arcs").waitFor();
      const anyBadge = page.locator('[data-testid^="sb-arc-break-badge-"]').first();
      await anyBadge.waitFor();
      const bbox = await anyBadge.boundingBox();
      assert.ok(bbox && bbox.height >= 44, `arc break badge height must be >= 44px on phone (got ${bbox?.height})`);
      await anyBadge.click();
      const overflowArc = await page.evaluate(() => {
        const root = document.querySelector(".sb-root");
        return {
          doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          root: root ? root.scrollWidth - root.clientWidth : 0,
        };
      });
      assert.ok(overflowArc.doc <= 2, `unexpected document overflow on 390px arcs: ${overflowArc.doc}`);
      assert.ok(overflowArc.root <= 2, `unexpected .sb-root overflow on 390px arcs: ${overflowArc.root}`);
      await shot(page, "phone-light-arcs-badge.png");
    })(), 90_000);
  } finally {
    await ctx.close();
  }
});
