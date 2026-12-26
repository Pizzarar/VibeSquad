// Browser test for Storybook authoring repair pass (U1, U2, minors, end-to-end S5 Undo).
// Demo data ONLY — fictional "Harbor Watch" project; never references any private game data.
// Runs in real Chromium via Vite dev server against a temporary git repo + real handleStorybookAuthorRoute.
import "./setup/hermetic.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { authorFor } from "../server/storybook/author.mjs";
import { marksFor } from "../server/storybook/marks.mjs";
import { handleStorybookAuthorRoute, handleStorybookMarksRoute } from "../server/storybook/api.mjs";
import { REPO_ROOT, withStepTimeout, closeBrowser, findBrowser, resolvePlaywright, browserSkipReason } from "../scripts/ui-overlap/env.mjs";

const fromRepo = (mod) => import(pathToFileURL(path.join(REPO_ROOT, mod)).href);
const T = { timeout: 180_000 };
const SHOTS = process.env.SB_AUTHOR_SHOTS || "";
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
    members: [
      { id: "lookout", callsign: "Lookout", name: "Lookout", bio: "Watches the fog line.", trait_text: "", key: "", size: 0, unlock: "" },
    ],
  }, null, 2) + "\n",
  "data/questlines.json": JSON.stringify({
    meta: {},
    questlines: {
      broker: {
        steps: [
          { id: "broker_1", title: "Lantern Parts", story: "Bring three brass seals from the jetty.", task: { type: "deliver", item_id: "brass_seal", qty: 3 }, rep: 0.05 },
          { id: "broker_2", title: "Pier Watch", story: "Clear the fog bell before tide turns.", task: { type: "reach", location: "fog_bell", qty: 1 }, rep: 0.1 },
          { id: "broker_3", title: "Evening Ledger", story: "Extract with the dock manifest.", task: { type: "extract", location: "old_quay", qty: 1 }, rep: 0.15 },
        ],
      },
      medic: {
        steps: [
          { id: "medic_1", title: "Clean Linen", story: "Drop off fresh cloth at the bay clinic.", task: { type: "deliver", item_id: "linen_roll", qty: 2 }, rep: 0.05 },
        ],
      },
    },
  }, null, 2) + "\n",
  "data/trader_relations.json": JSON.stringify({
    meta: {},
    traders: {
      broker: { rivals: ["medic"], lines: { greeting: "Keep your boots dry.", wary: "The manifest came up light." } },
      medic: { rivals: ["broker"], lines: { greeting: "Hold still a second." } },
    },
  }, null, 2) + "\n",
  "docs/review/text_review.csv":
    "﻿group,source,file,line,data_path,id,current_text,where_seen,length_budget,tags,confidence,appendix,owner_rewrite,status,speaker,owner_note,reviewed_hash\n" +
    'Trader questlines,data,data/questlines.json,1,"[""questlines"", ""broker"", ""steps"", 1, ""story""]",broker_2,Clear the fog bell before tide turns.,quests,,,verify,,,DRAFT,Broker,,\n',
};

function buildDemoSnapshot(dataRoot, { ref = "origin/main", sha = "0123456789abcdef0123456789abcdef01234567", availableRefs = ["origin/main"] } = {}) {
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(dataRoot, rel), "utf8"));
  const tradersDoc = readJson("data/traders.json").traders;
  const qlDoc = readJson("data/questlines.json").questlines;
  const relDoc = readJson("data/trader_relations.json").traders;
  const entities = [];
  const arcs = [];

  for (const [tid, t] of Object.entries(tradersDoc)) {
    entities.push({
      id: tid,
      kind: "trader",
      display: t.display_name || tid,
      aliases: [],
      source: { path: "data/traders.json", line: 1 },
      links: [],
      production: "draft",
      data: { description: t.description || "", level_0: Boolean(t.level_0), rivals: relDoc[tid]?.rivals ?? [] },
    });
    const relLines = relDoc[tid]?.lines ?? {};
    for (const [key, text] of Object.entries(relLines)) {
      entities.push({
        id: `rel:${tid}:${key}`,
        kind: "line",
        display: `${t.display_name}: ${key}`,
        aliases: [],
        source: { path: "data/trader_relations.json", line: 1 },
        links: [{ rel: "spoken_by", kind: "trader", id: tid }],
        production: "draft",
        data: { origin: "trader_relations", speaker: tid, speakerKind: "trader", speakerId: tid, band: key, text, current_text: text, status: "DRAFT" },
      });
    }
    const steps = [];
    const qlSteps = qlDoc[tid]?.steps ?? [];
    let chainRep = 0;
    qlSteps.forEach((s, i) => {
      chainRep += Number(s.rep ?? 0);
      const stepLines = [];
      if (String(s.story ?? "").trim()) {
        const lid = `q:${s.id}:story`;
        entities.push({
          id: lid,
          kind: "line",
          display: `${t.display_name} ${s.id}`,
          aliases: [],
          source: { path: "data/questlines.json", line: 1 },
          links: [{ rel: "spoken_by", kind: "trader", id: tid }],
          production: "draft",
          data: { origin: "csv", file: "data/questlines.json", data_path: JSON.stringify(["questlines", tid, "steps", i, "story"]), id: s.id, speaker: tid, speakerKind: "trader", speakerId: tid, text: s.story, current_text: s.story, status: "DRAFT" },
        });
        stepLines.push({ id: lid, field: "story" });
      }
      entities.push({
        id: s.id,
        kind: "quest_step",
        display: s.title || s.id,
        aliases: [],
        source: { path: "data/questlines.json", line: 1 },
        links: [],
        production: "draft",
        data: { trader: tid, index: i + 1, task: s.task ?? null, rep: s.rep ?? 0.05 },
      });
      steps.push({ id: s.id, index: i + 1, gates: [], lines: stepLines });
    });
    arcs.push({ trader: tid, display: t.display_name || tid, level_0: Boolean(t.level_0), chain_rep: Number(chainRep.toFixed(2)), steps, reactions: [] });
  }

  return {
    schemaVersion: 1,
    project: "demo",
    ref,
    sha,
    defaultRef: "origin/main",
    availableRefs,
    generatedAt: "2026-12-26T12:00:00Z",
    commitDate: "2026-12-26T11:30:00Z",
    fetchedAt: "2026-12-26T11:45:00Z",
    warnings: [],
    entities,
    findings: [],
    arc: { arcs, playOrder: [], gaps: [], notDerivable: [] },
  };
}

const TEST_TMP = process.env.VS_TEST_TMPDIR || path.join(os.homedir(), ".cache", "vs-test-tmp", "hub674");
let vite, browser, origin, temp, fakeOrigin, fakeClone, wtRoot, teams;
let savedHome, savedIgnore;
let failNextRefetch = false;
let refetchDelayMs = 0;

const REVIEW_BRANCH = "storybook/review-2026-12-26";
const wtPath = () => path.join(wtRoot, "storybook-review-2026-12-26");
const wtPathFor = (_repo, branch) => path.join(wtRoot, branch.replace(/[^a-z0-9._-]+/gi, "-"));

function snapshotForRef(requestedRef) {
  const hasReview = fs.existsSync(wtPath());
  const availableRefs = hasReview ? ["origin/main", REVIEW_BRANCH] : ["origin/main"];
  const isReview = requestedRef === REVIEW_BRANCH && hasReview;
  const root = isReview ? wtPath() : fakeClone;
  const ref = isReview ? REVIEW_BRANCH : "origin/main";
  const sha = git(root, "rev-parse", "HEAD");
  return buildDemoSnapshot(root, { ref, sha, availableRefs });
}

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name) });
}

before(async () => {
  if (unavailable) return;
  fs.mkdirSync(TEST_TMP, { recursive: true });
  temp = fs.mkdtempSync(path.join(TEST_TMP, "sb-author-browser-"));
  fakeOrigin = path.join(temp, "origin");
  fakeClone = path.join(temp, "clone");
  wtRoot = path.join(temp, "wt");
  const vsHome = path.join(temp, "vs-home");
  fs.mkdirSync(fakeOrigin, { recursive: true });
  fs.mkdirSync(vsHome, { recursive: true });
  git(fakeOrigin, "init", "-q", "-b", "main");
  for (const [rel, body] of Object.entries(DEMO_FILES)) {
    fs.mkdirSync(path.dirname(path.join(fakeOrigin, rel)), { recursive: true });
    fs.writeFileSync(path.join(fakeOrigin, rel), body);
  }
  git(fakeOrigin, "add", "-A");
  git(fakeOrigin, "commit", "-q", "-m", "demo seed");
  execFileSync("git", ["clone", "-q", fakeOrigin, fakeClone], { env: { ...process.env, ...GIT_ENV } });

  savedHome = process.env.VIBESQUAD_HOME;
  savedIgnore = process.env.VIBESQUAD_IGNORE_HOME_TEAMS;
  process.env.VIBESQUAD_HOME = vsHome;
  process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
  const { getLocalToken } = await fromRepo("server/auth.mjs");
  getLocalToken();

  teams = [{ id: "efi", name: "Harbor Watch", color: "#67a5f8", studioEnabled: false, lanes: [], paths: [fakeClone] }];
  const teamsFile = path.join(temp, "teams.json");
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  fs.writeFileSync(teamsFile, JSON.stringify({ teams }));

  const resolvePath = (p) => (p === fakeClone ? fakeClone : null);
  const authorApi = authorFor(fakeClone, { now: NOW, managedPath: wtPathFor, allowedGitRoots: [temp] });
  const marksApi = marksFor(fakeClone, { now: NOW, managedPath: wtPathFor, allowedGitRoots: [temp], autoCommitMs: 0 });
  const deps = {
    caller: { kind: "owner" },
    teams,
    resolvePath,
    allowedGitRoots: [temp],
    authorFor: () => authorApi,
    marksFor: () => marksApi,
  };

  const sendJson = (res, status, obj) => {
    res.statusCode = status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify(obj));
  };

  const read = createRequire(path.join(REPO_ROOT, "package.json"));
  const { createServer } = await import(pathToFileURL(read.resolve("vite")).href);
  vite = await createServer({
    configFile: false,
    root: REPO_ROOT,
    cacheDir: path.join(temp, "vite-cache"),
    logLevel: "silent",
    define: { __VS_APP_VERSION__: JSON.stringify("sb-author-browser") },
    server: { host: "127.0.0.1", port: 0, fs: { allow: [REPO_ROOT, fs.realpathSync(path.join(REPO_ROOT, "node_modules"))] } },
    plugins: [{
      name: "sb-author-browser-api",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const u = (req.url || "").split("?")[0];
          if (u === "/api/teams") return sendJson(res, 200, { teams, revision: "demo" });
          if (u === "/__vibesquad/health") return sendJson(res, 200, { ok: true, role: "owner", lanEnabled: false, exposedIps: [] });
          if (u === "/__vibesquad/decisions") return sendJson(res, 200, { ok: true, items: [] });
          if (u === "/__vibesquad/proposals/stages") return sendJson(res, 200, { ok: true, stages: {} });
          if (u === "/__vibesquad/proposals/find") return sendJson(res, 200, { ok: true, items: [] });
          if (u === "/__vibesquad/leave") return sendJson(res, 200, { ok: true, projects: [{ id: "efi", keepBuilding: false }] });
          if (u.startsWith("/__vibesquad/scheduler/")) return sendJson(res, 200, { ok: true, projects: { efi: { project: "efi", held: false, waveNumber: 1 } }, work: [], events: [], pending: {} });
          if (u === "/api/storybook/efi/changes") return sendJson(res, 200, { first: true, from: null, to: { sha: "01234567", total: 0 }, counts: { new: 0, changed: 0, gone: 0 }, new: [], changed: [], gone: [] });
          if (u === "/api/storybook/efi/suggestions") return sendJson(res, 200, { exists: false, suggestions: [], dismissed: [] });
          if (u === "/api/storybook/efi" && req.method === "HEAD") { res.statusCode = 200; return res.end(); }
          if (u === "/api/storybook/efi" && (req.method === "GET" || req.method === "POST")) {
            const reqRef = new URL(req.url || "/", "http://local").searchParams.get("ref") || "";
            const respond = () => {
              if (failNextRefetch) {
                failNextRefetch = false;
                return sendJson(res, 500, { error: "simulated refetch failure" });
              }
              return sendJson(res, 200, snapshotForRef(reqRef));
            };
            if (refetchDelayMs > 0) {
              const ms = refetchDelayMs;
              setTimeout(respond, ms);
              return;
            }
            return respond();
          }
          if (u === "/api/storybook/efi/refresh" && req.method === "POST") {
            const reqRef = new URL(req.url || "/", "http://local").searchParams.get("ref") || "";
            return sendJson(res, 200, { ...snapshotForRef(reqRef), fetched: true, nextFetchAt: null });
          }
          if (handleStorybookAuthorRoute(req, res, deps)) return;
          if (handleStorybookMarksRoute(req, res, deps)) return;
          return next();
        });
      },
    }],
  });
  await vite.listen();
  origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
  browser = await withStepTimeout("chromium.launch", pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"] }), 50_000);
});

after(async () => {
  await closeBrowser(browser, { force: true });
  if (vite) { vite.httpServer?.closeAllConnections(); await vite.close(); }
  if (savedHome === undefined) delete process.env.VIBESQUAD_HOME;
  else process.env.VIBESQUAD_HOME = savedHome;
  if (savedIgnore === undefined) delete process.env.VIBESQUAD_IGNORE_HOME_TEAMS;
  else process.env.VIBESQUAD_IGNORE_HOME_TEAMS = savedIgnore;
  if (temp) fs.rmSync(temp, { recursive: true, force: true });
});

async function openContext({ width, height, theme, mobile = false }) {
  const { getLocalToken } = await fromRepo("server/auth.mjs");
  const ctx = await browser.newContext({
    extraHTTPHeaders: { "x-vibesquad-token": getLocalToken() },
    viewport: { width, height },
    colorScheme: theme,
    ...(mobile ? { isMobile: true, hasTouch: true } : {}),
  });
  await ctx.addInitScript(({ t, ts, mobile }) => {
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.skin", mobile ? "off" : "final-mock");
    localStorage.setItem("vs.theme", t);
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": t }));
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
  }, { t: theme, ts: teams, mobile });
  ctx.setDefaultTimeout(15_000);
  const page = await ctx.newPage();
  await page.goto(origin + "/");
  return { ctx, page };
}

async function openStorybookQuests(page, mobile) {
  if (mobile) {
    await page.getByTestId("phone-cockpit").waitFor();
    await page.getByTestId("phone-more").click();
    await page.getByTestId("phone-storybook-btn").click();
  } else {
    await page.locator('[data-rail-project="efi"]').waitFor();
    await page.locator('[data-rail-project="efi"]').click();
    await page.waitForTimeout(200);
    const tab = page.locator("#station-tab-storybook");
    if (!(await tab.isVisible())) {
      const more = page.locator("summary.shell-v2-station-more-summary");
      if (await more.isVisible()) {
        await more.click();
      } else {
        const dump = await page.evaluate(() => ({
          url: location.href,
          tabCount: document.querySelectorAll("#station-tab-storybook").length,
          buttons: [...document.querySelectorAll("button")].slice(0, 30).map((b) => ({ id: b.id, text: b.textContent?.trim(), vis: b.checkVisibility?.() })),
        }));
        throw new Error(`station-tab-storybook not visible: ${JSON.stringify(dump)}`);
      }
    }
    await tab.click();
  }
  const guideClose = page.getByTestId("sb-guide-close");
  if (await guideClose.isVisible().catch(() => false)) {
    await guideClose.click();
    await page.getByTestId("sb-guide-back").waitFor({ state: "hidden" }).catch(() => {});
  }
  const viewsBtn = page.getByTestId("sb-mock-views-btn");
  if (!(await page.getByTestId("sb-tab-quests").isVisible().catch(() => false)) && (await viewsBtn.isVisible().catch(() => false))) {
    await viewsBtn.click();
    await page.getByTestId("sb-mock-views-menu").getByRole("menuitem", { name: /^Quests/ }).click();
  }
  await page.getByTestId("sb-tab-quests").waitFor();
  if (await guideClose.isVisible().catch(() => false)) {
    await guideClose.click();
    await page.getByTestId("sb-guide-back").waitFor({ state: "hidden" }).catch(() => {});
  }
  await page.getByTestId("sb-tab-quests").click();
  await page.getByTestId("sb-arc-broker").waitFor();
}

async function brokerStepOrder(page) {
  return page.locator('[data-testid="sb-arc-broker"] [data-testid^="sb-arc-step-"]').evaluateAll(
    (els) => els.map((el) => el.getAttribute("data-testid")?.replace("sb-arc-step-", "")),
  );
}

test("phone 390px: 44px targets, live row refresh on add/remove/reorder twice/undo, failed refetch, story remove full width, undo-blocked note, shots", { ...T, skip: unavailable }, async () => {
  const { ctx, page } = await openContext({ width: 390, height: 844, theme: "dark", mobile: true });
  try {
    await openStorybookQuests(page, true);
    assert.deepEqual(await brokerStepOrder(page), ["broker_1", "broker_2", "broker_3"]);

    // Dark + light before-reorder phone shots.
    await shot(page, "phone-390-dark-before.png");
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await shot(page, "phone-390-light-before.png");
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });

    // Item 3: on phone, story-line Remove stays full width and >= 44px tall.
    const storyRemoveMetrics = await page.getByTestId("sb-author-remove-story-broker_2").evaluate((el) => {
      const parent = el.closest(".sb-arc-line");
      const ps = parent ? getComputedStyle(parent) : null;
      const innerW = parent && ps ? parent.clientWidth - parseFloat(ps.paddingLeft) - parseFloat(ps.paddingRight) : 0;
      const box = el.getBoundingClientRect();
      return { w: box.width, h: box.height, innerW };
    });
    assert.ok(storyRemoveMetrics.h >= 44, `phone story remove height >= 44, got ${storyRemoveMetrics.h}`);
    assert.ok(storyRemoveMetrics.w >= storyRemoveMetrics.innerW - 2, `phone story remove should stay full width (${storyRemoveMetrics.w} vs ${storyRemoveMetrics.innerW})`);

    // U1: expand + Add step form to measure .sb-author-input and .sb-author-btn sizes.
    await page.getByTestId("sb-author-add-step-broker").click();
    await page.getByTestId("sb-author-add-step-form-broker").waitFor();

    const taskOptions = await page.locator('[data-testid="sb-author-add-step-form-broker"] select option').allTextContents();
    assert.deepEqual(taskOptions, ["No task", "Deliver item", "Defeat enemy", "Extract safely", "Reach location", "Other objective"]);
    const formText = await page.getByTestId("sb-author-add-step-form-broker").innerText();
    assert.match(formText, /a-z, 0-9, _ or -/);

    const metrics = await page.evaluate(() => {
      const btnBoxes = [...document.querySelectorAll(".sb-author-btn")].map((el) => ({ cls: el.className, h: el.getBoundingClientRect().height, w: el.getBoundingClientRect().width }));
      const moveBoxes = [...document.querySelectorAll(".sb-author-move-btn")].map((el) => ({ h: el.getBoundingClientRect().height, w: el.getBoundingClientRect().width }));
      const inputBoxes = [...document.querySelectorAll(".sb-author-input")].map((el) => ({ h: el.getBoundingClientRect().height, w: el.getBoundingClientRect().width }));
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        minBtnH: Math.min(...btnBoxes.map((b) => b.h)),
        minMoveW: Math.min(...moveBoxes.map((b) => b.w)),
        minMoveH: Math.min(...moveBoxes.map((b) => b.h)),
        minInputH: Math.min(...inputBoxes.map((b) => b.h)),
      };
    });
    assert.ok(metrics.minBtnH >= 44, `expected .sb-author-btn >= 44px high on phone, got ${metrics.minBtnH}`);
    assert.ok(metrics.minInputH >= 44, `expected .sb-author-input >= 44px high on phone, got ${metrics.minInputH}`);
    assert.ok(metrics.minMoveW >= 44 && metrics.minMoveH >= 44, `expected up/down buttons >= 44x44 on phone, got ${metrics.minMoveW}x${metrics.minMoveH}`);
    assert.ok(metrics.scrollWidth <= metrics.innerWidth, `overflow at 390px: scrollWidth=${metrics.scrollWidth} innerWidth=${metrics.innerWidth}`);

    // Add a new step -> assert the new row appears ON SCREEN without reload, and freshness switches to review copy.
    const addForm = page.getByTestId("sb-author-add-step-form-broker");
    await addForm.getByLabel("Step id").fill("broker_4");
    await addForm.getByLabel("Step title").fill("Night Signal");
    await addForm.getByRole("button", { name: "Save step" }).click();
    await page.getByTestId("sb-arc-step-broker_4").waitFor();
    assert.deepEqual(await brokerStepOrder(page), ["broker_1", "broker_2", "broker_3", "broker_4"]);
    await page.getByTestId("sb-readonly-tag-mobile").waitFor();

    // Armed Confirm state (plain title, no raw id in confirmText) + shots.
    await page.getByTestId("sb-author-remove-step-broker_2").click();
    const confirmTxt = await page.getByTestId("sb-author-remove-step-broker_2-confirm").innerText();
    assert.match(confirmTxt, /Remove "Pier Watch" and its 1 line\?/);
    await shot(page, "phone-390-dark-confirm.png");
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await shot(page, "phone-390-light-confirm.png");
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });

    // Confirm remove -> row DISAPPEARS on screen without reload; banner uses plain title, not raw id or full branch name.
    await page.getByTestId("sb-author-remove-step-broker_2-yes").click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="sb-arc-step-broker_2"]'));
    assert.deepEqual(await brokerStepOrder(page), ["broker_1", "broker_3", "broker_4"]);
    const arcBanner = page.getByTestId("sb-arc-broker").getByTestId("sb-author-result");
    const bannerTxt = await arcBanner.innerText();
    assert.match(bannerTxt, /Removed step "Pier Watch"/);
    assert.doesNotMatch(bannerTxt, /broker_2/);
    assert.doesNotMatch(bannerTxt, /storybook\/review-/);
    const bannerTip = await arcBanner.locator(".sb-apply-result-txt").getAttribute("title");
    assert.match(bannerTip || "", /broker_2/);
    assert.match(bannerTip || "", /storybook\/review-2026-12-26/);

    // Undo remove -> row REAPPEARS on screen immediately without reload!
    await arcBanner.getByTestId("sb-author-undo").click();
    await page.getByTestId("sb-arc-step-broker_2").waitFor();
    assert.deepEqual(await brokerStepOrder(page), ["broker_1", "broker_2", "broker_3", "broker_4"]);

    // Reorder TWICE without reload: move broker_2 up, then down.
    const upBtn = page.locator('[data-testid="sb-author-step-controls-broker_2"] [aria-label="Move Pier Watch up"]');
    const downBtn = page.locator('[data-testid="sb-author-step-controls-broker_2"] [aria-label="Move Pier Watch down"]');
    await upBtn.click();
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid="sb-arc-broker"] [data-testid^="sb-arc-step-"]')].map((el) => el.getAttribute("data-testid")?.replace("sb-arc-step-", ""));
      return ids[0] === "broker_2" && ids[1] === "broker_1";
    });
    assert.deepEqual(await brokerStepOrder(page), ["broker_2", "broker_1", "broker_3", "broker_4"]);
    assert.equal(await upBtn.isDisabled(), true, "top step Move up must be disabled after refetch");

    await shot(page, "phone-390-dark-after.png");
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await shot(page, "phone-390-light-after.png");
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });

    await downBtn.click();
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid="sb-arc-broker"] [data-testid^="sb-arc-step-"]')].map((el) => el.getAttribute("data-testid")?.replace("sb-arc-step-", ""));
      return ids[0] === "broker_1" && ids[1] === "broker_2";
    });
    assert.deepEqual(await brokerStepOrder(page), ["broker_1", "broker_2", "broker_3", "broker_4"]);
    assert.equal(await upBtn.isDisabled(), false, "Move up re-enabled after moving back down");

    // Failed refetch: edit IS saved, controls stay disabled, banner says saved + press Refresh.
    failNextRefetch = true;
    await upBtn.click();
    await page.waitForFunction(() => /press Refresh/i.test(document.querySelector('[data-testid="sb-arc-step-broker_2"] [data-testid="sb-author-result"]')?.textContent || ""));
    assert.equal(await upBtn.isDisabled(), true, "controls stay disabled after failed refetch");
    assert.equal(await page.getByTestId("sb-author-add-step-broker").isDisabled(), true, "Add step stays disabled after failed refetch");
    // Refresh loads fresh rows and re-enables authoring controls.
    await page.getByTestId("sb-refresh").click();
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid="sb-arc-broker"] [data-testid^="sb-arc-step-"]')].map((el) => el.getAttribute("data-testid")?.replace("sb-arc-step-", ""));
      return ids[0] === "broker_2" && ids[1] === "broker_1";
    });
    assert.equal(await page.getByTestId("sb-author-add-step-broker").isDisabled(), false, "Add step re-enabled after Refresh");

    // Undo the saved reorder -> reverts back to broker_1 first.
    await page.getByTestId("sb-arc-step-broker_2").getByTestId("sb-author-undo").click();
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid="sb-arc-broker"] [data-testid^="sb-arc-step-"]')].map((el) => el.getAttribute("data-testid")?.replace("sb-arc-step-", ""));
      return ids[0] === "broker_1" && ids[1] === "broker_2";
    });

    // Cast sheet: + Add line shows inline Undo right inside CharacterSheet.
    await page.getByTestId("sb-tab-cast").click();
    await page.getByTestId("sb-cast-traders").getByRole("tab", { name: /Broker/i }).click();
    await page.getByTestId("sb-author-add-char-line-toggle").click();
    const charForm = page.getByTestId("sb-author-add-line-form");
    await charForm.getByLabel("Line key").fill("phone_note");
    await charForm.getByLabel("Dialogue line text").fill("Check the buoy before dusk.");
    await charForm.getByRole("button", { name: "Save line" }).click();
    const charUndo = page.locator('[data-testid^="sb-sheet-character-"] [data-testid="sb-author-undo"]');
    await charUndo.waitFor();
    await charUndo.click();
    await page.waitForFunction(() => /Undone/i.test(document.querySelector('[data-testid^="sb-sheet-character-"] [data-testid="sb-author-result"]')?.textContent || ""));

    // Review tab: + Add line shows inline Undo right inside MarksBar, and marking a line shows undo-unavailable note (item 8).
    await page.getByRole("tab", { name: /^Review/ }).click();
    await page.getByTestId("sb-marksbar").getByTestId("sb-author-add-line-toggle").click();
    const revForm = page.getByTestId("sb-marksbar").getByTestId("sb-author-add-line-form");
    await revForm.getByLabel("Speaker id").fill("broker");
    await revForm.getByLabel("Line key").fill("review_note");
    await revForm.getByLabel("Dialogue line text").fill("Tide table is posted.");
    await revForm.getByRole("button", { name: "Save line" }).click();
    await page.getByTestId("sb-marksbar").getByTestId("sb-author-undo").waitFor();
    // Save a mark on the broker_2 Review row (which is backed by text_review.csv) -> Undo disappears and one short line explains why.
    const broker2Row = page.locator('[data-testid="sb-row"]').filter({ hasText: "Clear the fog bell before tide turns." });
    if (!(await broker2Row.isVisible().catch(() => false))) {
      const groups = page.locator(".sb-tgroup-head");
      const nGroups = await groups.count();
      for (let i = 0; i < nGroups; i++) {
        await groups.nth(i).click();
        if (await broker2Row.isVisible().catch(() => false)) break;
      }
    }
    await broker2Row.locator('[data-testid="sb-mark"] .sb-mbtn-ok').click();
    await page.getByTestId("sb-marksbar").getByTestId("sb-author-undo-note").waitFor();
    const undoNote = await page.getByTestId("sb-marksbar").getByTestId("sb-author-undo-note").innerText();
    assert.match(undoNote, /mark was saved/i);
    assert.equal(await page.getByTestId("sb-marksbar").getByTestId("sb-author-undo").count(), 0);
  } finally {
    await ctx.close();
  }
});

test("desktop 1280px: compact controls, small story-line Remove, disabled during refetch, add/remove/reorder twice/undo live rows, shots", { ...T, skip: unavailable }, async () => {
  const { ctx, page } = await openContext({ width: 1280, height: 800, theme: "dark", mobile: false });
  try {
    await openStorybookQuests(page, false);
    assert.deepEqual(await brokerStepOrder(page), ["broker_1", "broker_2", "broker_3"]);

    // Dark + light before-reorder desktop shots.
    await shot(page, "desktop-1280-dark-before.png");
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await shot(page, "desktop-1280-light-before.png");
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });

    // Item 3: desktop story-line Remove is a small button (NOT full-width bar).
    const storyRemoveBox = await page.getByTestId("sb-author-remove-story-broker_2").evaluate((el) => {
      const parent = el.closest(".sb-arc-line");
      return { btnW: el.getBoundingClientRect().width, btnH: el.getBoundingClientRect().height, lineW: parent?.getBoundingClientRect().width ?? 0 };
    });
    assert.ok(storyRemoveBox.btnW < 120 && storyRemoveBox.btnW < storyRemoveBox.lineW / 2, `desktop story remove should be compact, got ${storyRemoveBox.btnW}px in ${storyRemoveBox.lineW}px line`);
    assert.ok(storyRemoveBox.btnH < 44, `desktop story remove height should stay compact, got ${storyRemoveBox.btnH}`);

    // Desktop controls stay compact (< 44px).
    await page.getByTestId("sb-author-add-step-broker").click();
    await page.getByTestId("sb-author-add-step-form-broker").waitFor();
    const metrics = await page.evaluate(() => {
      const btnBoxes = [...document.querySelectorAll(".sb-author-btn")].map((el) => el.getBoundingClientRect().height);
      const inputBoxes = [...document.querySelectorAll(".sb-author-input")].map((el) => el.getBoundingClientRect().height);
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        maxBtnH: Math.max(...btnBoxes),
        maxInputH: Math.max(...inputBoxes),
      };
    });
    assert.ok(metrics.maxBtnH < 44, `desktop .sb-author-btn should stay compact (<44px), got ${metrics.maxBtnH}`);
    assert.ok(metrics.maxInputH < 44, `desktop .sb-author-input should stay compact (<44px), got ${metrics.maxInputH}`);
    assert.ok(metrics.scrollWidth <= metrics.innerWidth, `overflow at 1280px: ${metrics.scrollWidth} > ${metrics.innerWidth}`);
    await page.getByTestId("sb-author-add-step-form-broker").getByRole("button", { name: "Cancel" }).click();

    // Add step live (works whether or not an earlier test left broker_4 on the shared review branch).
    const preReviewSteps = fs.existsSync(wtPath())
      ? JSON.parse(fs.readFileSync(path.join(wtPath(), "data/questlines.json"), "utf8")).questlines.broker.steps.map((s) => s.id)
      : ["broker_1", "broker_2", "broker_3"];
    await page.getByTestId("sb-author-add-step-broker").click();
    const addForm = page.getByTestId("sb-author-add-step-form-broker");
    await addForm.getByLabel("Step id").fill("broker_desk");
    await addForm.getByLabel("Step title").fill("Beacon Check");
    await addForm.getByRole("button", { name: "Save step" }).click();
    await page.getByTestId("sb-arc-step-broker_desk").waitFor();
    const expectedWithDesk = [...preReviewSteps, "broker_desk"];
    assert.deepEqual(await brokerStepOrder(page), expectedWithDesk);

    // Verify controls stay disabled while refetch is in flight.
    refetchDelayMs = 250;
    const upBtn = page.locator('[data-testid="sb-author-step-controls-broker_2"] [aria-label="Move Pier Watch up"]');
    const downBtn = page.locator('[data-testid="sb-author-step-controls-broker_2"] [aria-label="Move Pier Watch down"]');
    await upBtn.click();
    await page.waitForTimeout(80);
    assert.equal(await page.getByTestId("sb-author-add-step-broker").isDisabled(), true, "controls disabled while refetch is in flight");
    refetchDelayMs = 0;

    // Reorder #1 complete: rows updated ON SCREEN, Move up disabled, sb-flash on moved step, plain banner.
    const expectedSwap = ["broker_2", "broker_1", ...expectedWithDesk.slice(2)];
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid="sb-arc-broker"] [data-testid^="sb-arc-step-"]')].map((el) => el.getAttribute("data-testid")?.replace("sb-arc-step-", ""));
      return ids[0] === "broker_2" && ids[1] === "broker_1";
    });
    assert.deepEqual(await brokerStepOrder(page), expectedSwap);
    assert.equal(await upBtn.isDisabled(), true, "top step Move up disabled after reorder");
    const stepBanner = page.getByTestId("sb-arc-step-broker_2").getByTestId("sb-author-result");
    await stepBanner.waitFor();
    assert.match(await stepBanner.innerText(), /Moved "Pier Watch" up/);
    assert.doesNotMatch(await stepBanner.innerText(), /broker_2/);
    assert.doesNotMatch(await stepBanner.innerText(), /storybook\/review-/);
    assert.equal(
      await page.getByTestId("sb-arc-step-broker_2").evaluate((el) => el.classList.contains("sb-flash")),
      true,
      "moved step should be highlighted with sb-flash",
    );

    // Dark + light after-reorder desktop shots.
    await shot(page, "desktop-1280-dark-after.png");
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await shot(page, "desktop-1280-light-after.png");
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });

    // Reorder #2: move broker_2 back down -> rows update again immediately!
    await downBtn.click();
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid="sb-arc-broker"] [data-testid^="sb-arc-step-"]')].map((el) => el.getAttribute("data-testid")?.replace("sb-arc-step-", ""));
      return ids[0] === "broker_1" && ids[1] === "broker_2";
    });
    assert.deepEqual(await brokerStepOrder(page), expectedWithDesk);
    assert.equal(await upBtn.isDisabled(), false);

    // Undo reorder #2 -> back to broker_2 first immediately!
    await page.getByTestId("sb-arc-step-broker_2").getByTestId("sb-author-undo").click();
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid="sb-arc-broker"] [data-testid^="sb-arc-step-"]')].map((el) => el.getAttribute("data-testid")?.replace("sb-arc-step-", ""));
      return ids[0] === "broker_2" && ids[1] === "broker_1";
    });
    assert.deepEqual(await brokerStepOrder(page), expectedSwap);

    // Armed Confirm state shots (desktop dark + light).
    await page.getByTestId("sb-author-remove-step-broker_2").click();
    await page.getByTestId("sb-author-remove-step-broker_2-confirm").waitFor();
    await shot(page, "desktop-1280-dark-confirm.png");
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await shot(page, "desktop-1280-light-confirm.png");
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });

    // Remove broker_2 -> disappears immediately; Undo -> reappears immediately!
    await page.getByTestId("sb-author-remove-step-broker_2-yes").click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="sb-arc-step-broker_2"]'));
    assert.deepEqual(await brokerStepOrder(page), expectedSwap.filter((id) => id !== "broker_2"));
    await page.getByTestId("sb-arc-broker").getByTestId("sb-author-undo").click();
    await page.getByTestId("sb-arc-step-broker_2").waitFor();
    assert.deepEqual(await brokerStepOrder(page), expectedSwap);
  } finally {
    refetchDelayMs = 0;
    failNextRefetch = false;
    await ctx.close();
  }
});
