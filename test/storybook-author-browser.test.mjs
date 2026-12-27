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
          { id: "medic_2", title: "Bay Check", story: "Check the lantern oil in the clinic ward.", task: { type: "reach", location: "old_quay", qty: 1 }, rep: 0.05 },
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
  "tools/review_pack.py": [
    "import csv, json, os, sys",
    "def csv_unsafe(v):",
    "    s = str(v or '')",
    "    return s[1:] if len(s) >= 2 and s[0] == \"'\" and s[1] in '+-=@' else s",
    "def load_rows(p):",
    "    with open(p, 'r', encoding='utf-8-sig', newline='') as f:",
    "        return list(csv.DictReader(f))",
    "args = sys.argv[1:]",
    "if args == ['--write']:",
    "    os.makedirs('docs/review', exist_ok=True)",
    "    with open('docs/review/TEXT_REVIEW.md', 'w', encoding='utf-8') as f:",
    "        f.write('synthetic review pack\\n')",
    "    sys.exit(0)",
    "if len(args) >= 2 and args[0] == '--apply':",
    "    csv_path = args[1]",
    "    do_write = '--yes' in args[2:]",
    "    applied = 0",
    "    for r in load_rows(csv_path):",
    "        if csv_unsafe(r.get('status')).strip() != 'OWNER-OK':",
    "            continue",
    "        rw = csv_unsafe(r.get('owner_rewrite'))",
    "        if not rw.strip() or r.get('source') != 'data':",
    "            continue",
    "        rel = r.get('file', '')",
    "        segs = json.loads(r.get('data_path', '[]'))",
    "        with open(rel, 'r', encoding='utf-8') as f:",
    "            doc = json.load(f)",
    "        cur = doc",
    "        for k in segs[:-1]:",
    "            cur = cur[k]",
    "        key = segs[-1]",
    "        if cur.get(key) != csv_unsafe(r.get('current_text')):",
    "            print(f'REFUSED {rel} {json.dumps(segs)}: changed')",
    "            continue",
    "        if do_write:",
    "            cur[key] = rw",
    "            with open(rel, 'w', encoding='utf-8') as f:",
    "                json.dump(doc, f, indent=2)",
    "                f.write('\\n')",
    "        applied += 1",
    "        print(f'APPLY {rel} {json.dumps(segs)}')",
    "    print(f'applied={applied}')",
    "    sys.exit(0)",
    "sys.exit(0)",
  ].join("\n") + "\n",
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

async function assertInViewport(locator, label, { minTop = 0, timeoutMs = 3000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let info;
  while (true) {
    info = await locator.evaluate((el, mTop) => {
      const r = el.getBoundingClientRect();
      return {
        top: r.top,
        bottom: r.bottom,
        left: r.left,
        right: r.right,
        vh: window.innerHeight,
        vw: window.innerWidth,
        mTop,
      };
    }, minTop);
    const ok = info.top >= info.mTop - 1 && info.bottom <= info.vh + 1 && info.bottom > info.top;
    if (ok || Date.now() >= deadline) {
      assert.ok(
        ok,
        `${label} should be inside viewport (top=${info.top.toFixed(1)}, bottom=${info.bottom.toFixed(1)}, minTop=${info.mTop.toFixed(1)}, vh=${info.vh})`,
      );
      return;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
}

async function shotPair(page, prefix) {
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await shot(page, `${prefix.replace("{theme}", "dark")}`);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await shot(page, `${prefix.replace("{theme}", "light")}`);
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
}

test("phone 390px: C1-C10, 44px targets, live row refresh, focus, derived ID, switch notice, banner Refresh, shots", { ...T, skip: unavailable }, async () => {
  const { ctx, page } = await openContext({ width: 390, height: 844, theme: "dark", mobile: true });
  try {
    await openStorybookQuests(page, true);
    assert.deepEqual(await brokerStepOrder(page), ["broker_1", "broker_2", "broker_3"]);

    // C5: on phone, story-line button reads "Clear story", stays full width, >= 44px tall, with >= 10px gap above OK/Redo/Edit.
    const storyBtn = page.getByTestId("sb-author-remove-story-broker_2");
    assert.equal((await storyBtn.innerText()).trim(), "Clear story");
    const storyMetrics = await storyBtn.evaluate((el) => {
      const parent = el.closest(".sb-arc-line");
      const ps = parent ? getComputedStyle(parent) : null;
      const innerW = parent && ps ? parent.clientWidth - parseFloat(ps.paddingLeft) - parseFloat(ps.paddingRight) : 0;
      const box = el.getBoundingClientRect();
      const actions = parent?.querySelector(".sb-arc-actions")?.getBoundingClientRect();
      return { w: box.width, h: box.height, innerW, gapBelow: actions ? actions.top - box.bottom : 999 };
    });
    assert.ok(storyMetrics.h >= 44, `phone Clear story height >= 44, got ${storyMetrics.h}`);
    assert.ok(storyMetrics.w >= storyMetrics.innerW - 2, `phone Clear story should stay full width (${storyMetrics.w} vs ${storyMetrics.innerW})`);
    assert.ok(storyMetrics.gapBelow >= 10, `phone Clear story needs >= 10px gap above OK/Redo/Edit, got ${storyMetrics.gapBelow}`);

    // C9: expand + Add step form -> Title focused, Step ID tucked under Advanced, measures >= 44px targets.
    await page.getByTestId("sb-author-add-step-broker").click();
    const addForm = page.getByTestId("sb-author-add-step-form-broker");
    await addForm.waitFor();
    assert.equal(await addForm.getByLabel("Step id").count(), 0, "Step ID hidden until Advanced is opened");
    const taskOptions = await addForm.locator("select option").allTextContents();
    assert.deepEqual(taskOptions, ["No task", "Deliver item", "Defeat enemy", "Extract safely", "Reach location", "Other objective"]);
    await addForm.getByLabel("Step title").fill("Night Signal");
    await shotPair(page, "phone-390-{theme}-add-form.png");

    // Open Advanced to confirm derived ID & 44px inputs/buttons.
    await page.getByTestId("sb-author-add-step-advanced-broker").click();
    assert.equal(await addForm.getByLabel("Step id").inputValue(), "night_signal");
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
    const headMetrics = await page.evaluate(() => {
      const head = document.querySelector("header.sb-head");
      const root = document.querySelector(".sb-root");
      if (!head || !root) return null;
      const hr = head.getBoundingClientRect();
      const buttons = [...head.querySelectorAll("button")].filter((el) => {
        const s = getComputedStyle(el);
        return s.display !== "none" && s.visibility !== "hidden" && el.getBoundingClientRect().width > 0;
      }).map((el) => {
        const r = el.getBoundingClientRect();
        return { cls: el.className, text: el.textContent?.trim(), left: r.left, right: r.right, w: r.width, h: r.height };
      });
      return {
        innerWidth: window.innerWidth,
        rootScrollWidth: root.scrollWidth,
        rootClientWidth: root.clientWidth,
        headScrollWidth: head.scrollWidth,
        headClientWidth: head.clientWidth,
        headLeft: hr.left,
        headRight: hr.right,
        headHeight: hr.height,
        buttons,
      };
    });
    assert.ok(headMetrics, "header.sb-head should exist on phone");
    assert.ok(headMetrics.headScrollWidth <= headMetrics.headClientWidth, `header.sb-head overflows at 390px: scrollWidth=${headMetrics.headScrollWidth} clientWidth=${headMetrics.headClientWidth}`);
    assert.ok(headMetrics.headRight <= headMetrics.innerWidth + 0.5, `header.sb-head right=${headMetrics.headRight} > innerWidth=${headMetrics.innerWidth}`);
    assert.ok(headMetrics.rootScrollWidth <= headMetrics.rootClientWidth, `.sb-root overflows at 390px: scrollWidth=${headMetrics.rootScrollWidth} clientWidth=${headMetrics.rootClientWidth}`);
    for (const b of headMetrics.buttons) {
      assert.ok(b.left >= -0.5 && b.right <= headMetrics.innerWidth + 0.5, `header button "${b.text}" (${b.cls}) clipped at 390px: [${b.left}, ${b.right}]`);
      assert.ok(b.h >= 44, `header button "${b.text}" (${b.cls}) height >= 44 on phone, got ${b.h}`);
    }
    await page.getByTestId("sb-author-add-step-advanced-broker").click();

    // C1 + C3 (first edit from game copy creates review copy, says "Switched to your review copy" ONCE) + C9 (uses derived ID night_signal).
    await addForm.getByRole("button", { name: "Save step" }).click();
    const addedStep = page.getByTestId("sb-arc-step-night_signal");
    await addedStep.waitFor();
    await page.waitForTimeout(350);
    assert.deepEqual(await brokerStepOrder(page), ["broker_1", "broker_2", "broker_3", "night_signal"]);

    // C2: badge says "Your review copy: edits go here, not the game" (never "Read-only").
    const mobileTag = await page.getByTestId("sb-readonly-tag-mobile").innerText();
    assert.match(mobileTag, /Your review copy: edits go here, not the game/);
    assert.doesNotMatch(mobileTag, /read-only/i);

    const addBanner = addedStep.getByTestId("sb-author-result");
    const addBannerTxt = await addBanner.innerText();
    assert.match(addBannerTxt, /Switched to your review copy\./);
    assert.match(addBannerTxt, /Added step "Night Signal"/);
    assert.equal(await addedStep.evaluate((el) => el.classList.contains("sb-flash")), true, "newly added step should flash");
    await assertInViewport(addedStep, "phone added step");
    await assertInViewport(addBanner.getByTestId("sb-author-undo"), "phone added step Undo");
    await shotPair(page, "phone-390-{theme}-after-add.png");

    // C1 + C7: remove broker_2 -> banner + Undo appear where removed row was, scrolled into view, focus moved off body.
    await page.getByTestId("sb-author-remove-step-broker_2").click();
    const confirmTxt = await page.getByTestId("sb-author-remove-step-broker_2-confirm").innerText();
    assert.match(confirmTxt, /Remove "Pier Watch" and its 1 line\?/);
    await page.getByTestId("sb-author-remove-step-broker_2-yes").click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="sb-arc-step-broker_2"]'));
    await page.waitForTimeout(350);
    assert.deepEqual(await brokerStepOrder(page), ["broker_1", "broker_3", "night_signal"]);

    const removedSlot = page.getByTestId("sb-arc-removed-slot");
    await removedSlot.waitFor();
    const slotOrder = await page.locator('[data-testid="sb-arc-broker"] .sb-arc-steps > li').evaluateAll(
      (els) => els.map((el) => el.getAttribute("data-testid")),
    );
    assert.deepEqual(slotOrder, ["sb-arc-step-broker_1", "sb-arc-removed-slot", "sb-arc-step-broker_3", "sb-arc-step-night_signal"], "removed banner sits where removed row was");
    const arcBanner = removedSlot.getByTestId("sb-author-result");
    const bannerTxt = await arcBanner.innerText();
    assert.match(bannerTxt, /Removed step "Pier Watch"/);
    assert.doesNotMatch(bannerTxt, /Switched to your review copy/, "switch notice must appear only once");
    assert.doesNotMatch(bannerTxt, /broker_2/);
    assert.doesNotMatch(bannerTxt, /storybook\/review-/);
    await assertInViewport(removedSlot, "phone removed slot");
    await assertInViewport(arcBanner.getByTestId("sb-author-undo"), "phone removed Undo");
    const activeAfterRemove = await page.evaluate(() => {
      const el = document.activeElement;
      return Boolean(el && el !== document.body && el.closest('[data-testid="sb-arc-removed-slot"]'));
    });
    assert.equal(activeAfterRemove, true, "C7: focus moved to removed result banner (not body)");
    await shotPair(page, "phone-390-{theme}-after-remove.png");

    // Undo remove -> row REAPPEARS immediately without reload.
    await arcBanner.getByTestId("sb-author-undo").click();
    await page.getByTestId("sb-arc-step-broker_2").waitFor();
    assert.deepEqual(await brokerStepOrder(page), ["broker_1", "broker_2", "broker_3", "night_signal"]);

    // C3 Case B on phone: switch back to Game (main) while review copy exists; first edit loads review copy & warns without mutating.
    await page.getByTestId("sb-ref-select-mobile").selectOption("origin/main");
    await page.waitForFunction(() => !document.querySelector('[data-testid="sb-arc-step-night_signal"]'));
    const upOnGame = page.locator('[data-testid="sb-author-step-controls-broker_2"] [aria-label="Move Pier Watch up"]');
    await upOnGame.click();
    await page.getByTestId("sb-arc-step-night_signal").waitFor();
    const switchNoticePhone = await page.getByTestId("sb-notice").innerText();
    assert.match(switchNoticePhone, /Switched to your review copy/i);
    assert.deepEqual(await brokerStepOrder(page), ["broker_1", "broker_2", "broker_3", "night_signal"], "first edit from game copy loads review copy without mutating yet");
    await shotPair(page, "phone-390-{theme}-first-edit-game.png");

    // Second click on review copy now reorders!
    const upBtn = page.locator('[data-testid="sb-author-step-controls-broker_2"] [aria-label="Move Pier Watch up"]');
    const downBtn = page.locator('[data-testid="sb-author-step-controls-broker_2"] [aria-label="Move Pier Watch down"]');
    await upBtn.click();
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid="sb-arc-broker"] [data-testid^="sb-arc-step-"]')].map((el) => el.getAttribute("data-testid")?.replace("sb-arc-step-", ""));
      return ids[0] === "broker_2" && ids[1] === "broker_1";
    });
    assert.equal(await upBtn.isDisabled(), true, "top step Move up must be disabled after refetch");

    // Move back down.
    await downBtn.click();
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid="sb-arc-broker"] [data-testid^="sb-arc-step-"]')].map((el) => el.getAttribute("data-testid")?.replace("sb-arc-step-", ""));
      return ids[0] === "broker_1" && ids[1] === "broker_2";
    });

    // C8: Failed refetch -> banner has its own Refresh button!
    failNextRefetch = true;
    await upBtn.click();
    const bannerRefresh = page.getByTestId("sb-arc-step-broker_2").getByTestId("sb-author-refresh");
    await bannerRefresh.waitFor();
    assert.equal(await upBtn.isDisabled(), true, "controls stay disabled after failed refetch");
    assert.equal(await page.getByTestId("sb-author-add-step-broker").isDisabled(), true, "Add step stays disabled after failed refetch");
    await shotPair(page, "phone-390-{theme}-failed-refresh.png");
    await bannerRefresh.click();
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid="sb-arc-broker"] [data-testid^="sb-arc-step-"]')].map((el) => el.getAttribute("data-testid")?.replace("sb-arc-step-", ""));
      return ids[0] === "broker_2" && ids[1] === "broker_1";
    });
    assert.equal(await page.getByTestId("sb-author-add-step-broker").isDisabled(), false, "Add step re-enabled after banner Refresh");

    // Undo reorder -> back to broker_1 first.
    await page.getByTestId("sb-arc-step-broker_2").getByTestId("sb-author-undo").click();
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid="sb-arc-broker"] [data-testid^="sb-arc-step-"]')].map((el) => el.getAttribute("data-testid")?.replace("sb-arc-step-", ""));
      return ids[0] === "broker_1" && ids[1] === "broker_2";
    });

    // Review tab opens in focus mode, yet the compact session bar stays visible without hunting behind "Filters & tabs".
    await page.getByRole("tab", { name: /^Review/ }).click();
    await page.getByTestId("sb-focus-view").waitFor();
    const phoneMarksBar = page.getByTestId("sb-marksbar");
    await phoneMarksBar.waitFor();
    assert.equal(await page.getByTestId("sb-focus-chrome-toggle").getAttribute("aria-expanded"), "false", "focus chrome stays folded");
    assert.equal(await phoneMarksBar.getByTestId("sb-apply-open").isVisible(), true, "apply action stays visible in focus mode on phone");
    await assertInViewport(phoneMarksBar.getByTestId("sb-apply-open"), "phone focus apply button");
    const phoneFocusMetrics = await page.evaluate(() => {
      const sc = document.querySelector(".sb-mock-tabs-scroll") ?? document.querySelector(".sb-root") ?? document.documentElement;
      const body = document.querySelector(".sb-body") ?? sc;
      const bar = document.querySelector('[data-testid="sb-marksbar"]');
      const focusView = document.querySelector('[data-testid="sb-focus-view"]');
      const el = document.querySelector('[data-testid="sb-focus-actions"]');
      const r = el?.getBoundingClientRect();
      return {
        bodyScrollWidth: body.scrollWidth,
        bodyClientWidth: body.clientWidth,
        barRight: Math.round(bar?.getBoundingClientRect().right ?? 0),
        focusRight: Math.round(focusView?.getBoundingClientRect().right ?? 0),
        scrollHeight: sc.scrollHeight,
        clientHeight: sc.clientHeight,
        docScrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        cardVisible: Boolean(r && r.top >= 0 && r.bottom <= window.innerHeight),
      };
    });
    assert.ok(phoneFocusMetrics.docScrollWidth <= phoneFocusMetrics.innerWidth, `phone focus doc overflow: ${phoneFocusMetrics.docScrollWidth} > ${phoneFocusMetrics.innerWidth}`);
    assert.ok(phoneFocusMetrics.bodyScrollWidth <= phoneFocusMetrics.bodyClientWidth, `phone focus body overflow: ${phoneFocusMetrics.bodyScrollWidth} > ${phoneFocusMetrics.bodyClientWidth}`);
    assert.ok(phoneFocusMetrics.barRight <= phoneFocusMetrics.innerWidth + 1, `phone marksbar overflows right: ${phoneFocusMetrics.barRight} > ${phoneFocusMetrics.innerWidth}`);
    assert.ok(phoneFocusMetrics.focusRight <= phoneFocusMetrics.innerWidth + 1, `phone focus view overflows right: ${phoneFocusMetrics.focusRight} > ${phoneFocusMetrics.innerWidth}`);
    assert.equal(phoneFocusMetrics.cardVisible, true, "phone focus mark actions remain in viewport");
    assert.ok(phoneFocusMetrics.scrollHeight <= phoneFocusMetrics.clientHeight, `phone focus scrollHeight ${phoneFocusMetrics.scrollHeight} > clientHeight ${phoneFocusMetrics.clientHeight}`);

    await phoneMarksBar.getByTestId("sb-author-add-line-toggle").click();
    const revForm = phoneMarksBar.getByTestId("sb-author-add-line-form");
    await revForm.getByLabel("Speaker id").fill("broker");
    await revForm.getByLabel("Line key").fill("review_note");
    await revForm.getByLabel("Dialogue line text").fill("Tide table is posted.");
    await revForm.getByRole("button", { name: "Save line" }).click();
    await phoneMarksBar.getByTestId("sb-author-undo").waitFor();
    await assertInViewport(phoneMarksBar.getByTestId("sb-author-undo"), "phone focus add-line Undo");

    // Switch to List mode to mark broker_2 row and confirm undo-unavailable note persists across mode switch.
    await page.getByTestId("sb-mode-list").click();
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
    await phoneMarksBar.getByTestId("sb-author-undo-note").waitFor();
    assert.match(await phoneMarksBar.getByTestId("sb-author-undo-note").innerText(), /mark was saved/i);
  } finally {
    await ctx.close();
  }
});

test("desktop 1280px: C1-C10, compact controls, scroll-margin-top, focus, derived ID, switch notice, banner Refresh, no wrapped ×, shots", { ...T, skip: unavailable }, async () => {
  const { ctx, page } = await openContext({ width: 1280, height: 800, theme: "dark", mobile: false });
  try {
    await openStorybookQuests(page, false);
    // Phone test already created the review copy with night_signal, so desktop opens on origin/main (game copy).
    const preReviewSteps = JSON.parse(fs.readFileSync(path.join(wtPath(), "data/questlines.json"), "utf8")).questlines.broker.steps.map((s) => s.id);
    assert.deepEqual(await brokerStepOrder(page), ["broker_1", "broker_2", "broker_3"]);

    // C5: desktop Clear story is compact.
    const storyBtn = page.getByTestId("sb-author-remove-story-broker_2");
    assert.equal((await storyBtn.innerText()).trim(), "Clear story");
    const storyRemoveBox = await storyBtn.evaluate((el) => {
      const parent = el.closest(".sb-arc-line");
      return { btnW: el.getBoundingClientRect().width, btnH: el.getBoundingClientRect().height, lineW: parent?.getBoundingClientRect().width ?? 0 };
    });
    assert.ok(storyRemoveBox.btnW < 120 && storyRemoveBox.btnW < storyRemoveBox.lineW / 2, `desktop Clear story should be compact, got ${storyRemoveBox.btnW}px in ${storyRemoveBox.lineW}px line`);
    assert.ok(storyRemoveBox.btnH < 44, `desktop Clear story height should stay compact, got ${storyRemoveBox.btnH}`);

    // C3 Case B on desktop: first edit from game copy loads existing review copy & shows "Switched to your review copy" without mutating.
    const upOnGame = page.locator('[data-testid="sb-author-step-controls-broker_2"] [aria-label="Move Pier Watch up"]');
    await upOnGame.click();
    await page.getByTestId("sb-arc-step-night_signal").waitFor();
    assert.deepEqual(await brokerStepOrder(page), preReviewSteps, "first edit from game copy loads review copy without mutating");
    const deskNotice = await page.getByTestId("sb-mock-notice").innerText();
    assert.match(deskNotice, /Switched to your review copy/i);

    // C2: desktop review badge text.
    const deskTag = await page.getByTestId("sb-readonly-tag").innerText();
    assert.match(deskTag, /Your review copy: edits go here, not the game/);
    assert.doesNotMatch(deskTag, /read-only/i);
    await shotPair(page, "desktop-1280-{theme}-first-edit-game.png");

    // C9: Add form on desktop — compact, Title focused, Advanced toggles Step ID with editable override.
    await page.getByTestId("sb-author-add-step-broker").click();
    const addForm = page.getByTestId("sb-author-add-step-form-broker");
    await addForm.waitFor();
    assert.equal(await addForm.getByLabel("Step id").count(), 0);
    await addForm.getByLabel("Step title").fill("Beacon Check");
    await page.getByTestId("sb-author-add-step-advanced-broker").click();
    assert.equal(await addForm.getByLabel("Step id").inputValue(), "beacon_check");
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
    const deskHead = await page.evaluate(() => {
      const head = document.querySelector("header.sb-head");
      if (!head) return null; // final-mock station frame uses its own top bar
      const hr = head.getBoundingClientRect();
      return { innerWidth: window.innerWidth, scrollWidth: head.scrollWidth, clientWidth: head.clientWidth, right: hr.right };
    });
    if (deskHead) {
      assert.ok(deskHead.scrollWidth <= deskHead.clientWidth, `desktop header.sb-head overflows: ${deskHead.scrollWidth} > ${deskHead.clientWidth}`);
      assert.ok(deskHead.right <= deskHead.innerWidth + 0.5, `desktop header.sb-head right=${deskHead.right} > ${deskHead.innerWidth}`);
    }
    await shotPair(page, "desktop-1280-{theme}-add-form.png");

    // Override Step ID under Advanced to broker_desk and save -> scrolls to new step, flashes, Undo in viewport!
    await addForm.getByLabel("Step id").fill("broker_desk");
    await addForm.getByRole("button", { name: "Save step" }).click();
    const addedStep = page.getByTestId("sb-arc-step-broker_desk");
    await addedStep.waitFor();
    await page.waitForTimeout(350);
    const expectedWithDesk = [...preReviewSteps, "broker_desk"];
    assert.deepEqual(await brokerStepOrder(page), expectedWithDesk);
    const tabsBottom = await page.locator(".sb-tabs").evaluate((el) => el.getBoundingClientRect().bottom);
    await assertInViewport(addedStep, "desktop added step", { minTop: tabsBottom });
    await assertInViewport(addedStep.getByTestId("sb-author-undo"), "desktop added step Undo", { minTop: tabsBottom });
    assert.equal(await addedStep.evaluate((el) => el.classList.contains("sb-flash")), true, "desktop newly added step flashes");
    await shotPair(page, "desktop-1280-{theme}-after-add.png");

    // C6 + C10: reorder broker_2 up -> step title NOT hidden under sticky tab strip, and × does not wrap onto its own row.
    const upBtn = page.locator('[data-testid="sb-author-step-controls-broker_2"] [aria-label="Move Pier Watch up"]');
    const downBtn = page.locator('[data-testid="sb-author-step-controls-broker_2"] [aria-label="Move Pier Watch down"]');
    await upBtn.click();
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid="sb-arc-broker"] [data-testid^="sb-arc-step-"]')].map((el) => el.getAttribute("data-testid")?.replace("sb-arc-step-", ""));
      return ids[0] === "broker_2" && ids[1] === "broker_1";
    });
    await page.waitForTimeout(350);
    const stepBanner = page.getByTestId("sb-arc-step-broker_2").getByTestId("sb-author-result");
    const dismissWrap = await stepBanner.evaluate((el) => {
      const txt = el.querySelector(".sb-apply-result-txt")?.getBoundingClientRect();
      const x = el.querySelector(".sb-marksbar-dismiss")?.getBoundingClientRect();
      return { txtBottom: txt?.bottom ?? 0, xTop: x?.top ?? 0, xLeft: x?.left ?? 0, txtLeft: txt?.left ?? 0 };
    });
    assert.ok(dismissWrap.xTop < dismissWrap.txtBottom && dismissWrap.xLeft > dismissWrap.txtLeft, `C10: desktop × button must not wrap onto its own row (${JSON.stringify(dismissWrap)})`);
    const tabsBottomAfterMove = await page.locator(".sb-tabs").evaluate((el) => el.getBoundingClientRect().bottom);
    await assertInViewport(page.getByTestId("sb-arc-step-broker_2"), "desktop moved step below sticky tabs", { minTop: tabsBottomAfterMove });

    // C1 + C7: remove broker_2 -> banner + Undo appear where removed row was, inside viewport, focus moved.
    await page.getByTestId("sb-author-remove-step-broker_2").click();
    await page.getByTestId("sb-author-remove-step-broker_2-yes").click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="sb-arc-step-broker_2"]'));
    await page.waitForTimeout(350);
    const removedSlot = page.getByTestId("sb-arc-removed-slot");
    await removedSlot.waitFor();
    await assertInViewport(removedSlot, "desktop removed slot", { minTop: tabsBottomAfterMove });
    await assertInViewport(removedSlot.getByTestId("sb-author-undo"), "desktop removed Undo", { minTop: tabsBottomAfterMove });
    const deskActiveAfterRemove = await page.evaluate(() => {
      const el = document.activeElement;
      return Boolean(el && el !== document.body && el.closest('[data-testid="sb-arc-removed-slot"]'));
    });
    assert.equal(deskActiveAfterRemove, true, "C7: desktop focus moved to removed result banner (not body)");
    await shotPair(page, "desktop-1280-{theme}-after-remove.png");

    // Undo remove -> broker_2 returns.
    await removedSlot.getByTestId("sb-author-undo").click();
    await page.getByTestId("sb-arc-step-broker_2").waitFor();

    // C8: Failed refresh on desktop -> banner Refresh button reloads and re-enables controls.
    failNextRefetch = true;
    await downBtn.click();
    const bannerRefresh = page.getByTestId("sb-arc-step-broker_2").getByTestId("sb-author-refresh");
    await bannerRefresh.waitFor();
    await shotPair(page, "desktop-1280-{theme}-failed-refresh.png");
    await bannerRefresh.click();
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid="sb-arc-broker"] [data-testid^="sb-arc-step-"]')].map((el) => el.getAttribute("data-testid")?.replace("sb-arc-step-", ""));
      return ids[0] === "broker_1" && ids[1] === "broker_2";
    });
    assert.equal(await page.getByTestId("sb-author-add-step-broker").isDisabled(), false, "desktop Add step re-enabled after banner Refresh");

    // Review tab at 1280px opens in focus mode with pending changes + apply action visible and no scrolling added.
    await page.getByRole("tab", { name: /^Review/ }).click();
    await page.getByTestId("sb-focus-view").waitFor();
    const deskMarksBar = page.getByTestId("sb-marksbar");
    await deskMarksBar.waitFor();
    assert.equal(await page.getByTestId("sb-focus-chrome-toggle").getAttribute("aria-expanded"), "false", "desktop focus chrome stays folded");
    assert.equal(await deskMarksBar.getByTestId("sb-apply-open").isVisible(), true, "desktop apply action visible in focus mode");
    await assertInViewport(deskMarksBar.getByTestId("sb-apply-open"), "desktop focus apply button");
    // D: finished step banner from Quests tab must NOT linger in Review's session bar.
    assert.equal(await deskMarksBar.getByTestId("sb-author-result").count(), 0, "finished step banner must not linger in Review session bar");
    assert.equal(await deskMarksBar.getByTestId("sb-author-undo").count(), 0, "finished step Undo must not linger in Review session bar");
    const deskFocusMetrics = await page.evaluate(() => {
      const sc = document.querySelector(".sb-mock-tabs-scroll") ?? document.querySelector(".sb-root") ?? document.documentElement;
      return {
        scrollWidth: sc.scrollWidth,
        clientWidth: sc.clientWidth,
        scrollHeight: sc.scrollHeight,
        clientHeight: sc.clientHeight,
        docScrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
    });
    assert.ok(deskFocusMetrics.docScrollWidth <= deskFocusMetrics.innerWidth, `desktop focus doc overflow: ${deskFocusMetrics.docScrollWidth} > ${deskFocusMetrics.innerWidth}`);
    assert.ok(deskFocusMetrics.scrollWidth <= deskFocusMetrics.clientWidth, `desktop focus horizontal overflow: ${deskFocusMetrics.scrollWidth} > ${deskFocusMetrics.clientWidth}`);
    assert.ok(deskFocusMetrics.scrollHeight <= deskFocusMetrics.clientHeight, `desktop focus scrollHeight ${deskFocusMetrics.scrollHeight} > clientHeight ${deskFocusMetrics.clientHeight}`);
  } finally {
    refetchDelayMs = 0;
    failNextRefetch = false;
    await ctx.close();
  }
});

test("regressions A & F: add in one arc then move in another shows one banner; Put edits dialog opens, cancels, and confirms", { ...T, skip: unavailable }, async () => {
  const { ctx, page } = await openContext({ width: 1280, height: 800, theme: "dark", mobile: false });
  try {
    await openStorybookQuests(page, false);
    // Load the existing review copy via ref selector so edits operate directly on it.
    await page.getByTestId("sb-mock-ref-select").selectOption(REVIEW_BRANCH);
    await page.getByTestId("sb-arc-medic").waitFor();
    await page.getByTestId("sb-arc-step-night_signal").waitFor();

    // A: add a step to broker, then move a step in medic -> exactly ONE banner, inside medic's moved step row.
    await page.getByTestId("sb-author-add-step-broker").click();
    const addForm = page.getByTestId("sb-author-add-step-form-broker");
    await addForm.getByLabel("Step title").fill("Signal Check");
    await addForm.getByRole("button", { name: "Save step" }).click();
    await page.getByTestId("sb-arc-step-signal_check").waitFor();

    const medicUp = page.locator('[data-testid="sb-author-step-controls-medic_2"] [aria-label="Move Bay Check up"]');
    await medicUp.click();
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid="sb-arc-medic"] [data-testid^="sb-arc-step-"]')].map((el) => el.getAttribute("data-testid")?.replace("sb-arc-step-", ""));
      return ids[0] === "medic_2" && ids[1] === "medic_1";
    });
    const allArcBanners = page.locator('[data-testid="sb-arcs"] [data-testid="sb-author-result"]');
    assert.equal(await allArcBanners.count(), 1, "A: only one step banner across all arcs");
    assert.equal(await page.locator('[data-testid="sb-arc-broker"] [data-testid="sb-author-result"]').count(), 0, "A: broker arc must not show medic move banner");
    assert.equal(await page.locator('[data-testid="sb-arc-step-medic_2"] [data-testid="sb-author-result"]').count(), 1, "A: banner shown on moved medic step row");
    assert.match(await page.locator('[data-testid="sb-arc-step-medic_2"] [data-testid="sb-author-result"]').innerText(), /Moved "Bay Check" up/);

    // Undo medic move so fixture stays tidy.
    await page.locator('[data-testid="sb-arc-step-medic_2"] [data-testid="sb-author-undo"]').click();
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid="sb-arc-medic"] [data-testid^="sb-arc-step-"]')].map((el) => el.getAttribute("data-testid")?.replace("sb-arc-step-", ""));
      return ids[0] === "medic_1" && ids[1] === "medic_2";
    });

    // F: edit broker_2 story line in Review -> open "Put edits into the game files", cancel (no write), reopen & confirm (writes review copy only).
    const beforeMain = fs.readFileSync(path.join(fakeClone, "data/questlines.json"), "utf8");
    const wtQlPath = path.join(wtPath(), "data/questlines.json");
    const beforeWt = fs.readFileSync(wtQlPath, "utf8");
    const newStory = "Hold the fog bell lantern steady.";

    await page.getByRole("tab", { name: /^Review/ }).click();
    await page.getByTestId("sb-focus-view").waitFor();
    await page.getByTestId("sb-mode-list").click();
    const row = page.locator('[data-testid="sb-row"]').filter({ hasText: "Clear the fog bell before tide turns." });
    if (!(await row.isVisible().catch(() => false))) {
      const groups = page.locator(".sb-tgroup-head");
      const nGroups = await groups.count();
      for (let i = 0; i < nGroups; i++) {
        await groups.nth(i).click();
        if (await row.isVisible().catch(() => false)) break;
      }
    }
    await row.locator('[data-testid="sb-mark"] .sb-mbtn-edit').click();
    const form = row.getByTestId("sb-mark-form");
    await form.locator("textarea").fill(newStory);
    await form.getByRole("button", { name: "Save edit" }).click();
    await row.locator('[data-testid="sb-mark"][data-mark="edit"]').waitFor();

    const marksBar = page.getByTestId("sb-marksbar");
    const applyOpenBtn = marksBar.getByTestId("sb-apply-open");
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="sb-apply-open"]');
      return Boolean(btn && !btn.disabled);
    });
    await applyOpenBtn.click();

    const modal = page.getByTestId("sb-apply-modal");
    await modal.waitFor();
    await modal.getByTestId("sb-apply-summary").waitFor();
    assert.match(await modal.getByTestId("sb-apply-summary").innerText(), /1 edit in 1 game file/);
    const changeRow = modal.getByTestId("sb-apply-change").first();
    assert.equal((await changeRow.locator(".sb-apply-name").innerText()).trim(), "Broker quest");
    assert.equal((await changeRow.locator(".sb-apply-step").innerText()).trim(), "Pier Watch");
    assert.equal((await changeRow.locator(".sb-apply-field").innerText()).trim(), "Story line");
    const locEl = changeRow.locator(".sb-apply-loc");
    const locText = await locEl.innerText();
    assert.doesNotMatch(locText, /data\/questlines\.json|broker_2/, "raw path/id stay in tooltip only");
    assert.match((await locEl.getAttribute("title")) || "", /data\/questlines\.json/);
    assert.match((await locEl.getAttribute("title")) || "", /broker_2/);
    assert.match(await modal.getByTestId("sb-apply-changes").innerText(), new RegExp(newStory));

    // Cancel must close the modal and leave game files untouched.
    await modal.getByTestId("sb-apply-cancel").click();
    await modal.waitFor({ state: "hidden" });
    assert.equal(fs.readFileSync(wtQlPath, "utf8"), beforeWt, "F: cancel must not modify review copy JSON");
    assert.equal(fs.readFileSync(path.join(fakeClone, "data/questlines.json"), "utf8"), beforeMain, "F: cancel must not modify main checkout");

    // Reopen and Confirm must apply into the review copy only.
    await applyOpenBtn.click();
    await modal.waitFor();
    await modal.getByTestId("sb-apply-confirm").click();
    await modal.waitFor({ state: "hidden" });
    const applyResult = marksBar.getByTestId("sb-apply-result");
    await applyResult.waitFor();
    assert.match(await applyResult.innerText(), /data\/questlines\.json/);
    assert.match(fs.readFileSync(wtQlPath, "utf8"), new RegExp(newStory), "F: confirm writes new text to review copy");
    assert.equal(fs.readFileSync(path.join(fakeClone, "data/questlines.json"), "utf8"), beforeMain, "F: main checkout remains untouched");
  } finally {
    await ctx.close();
  }
});

test("sb-author-cast-more: Cast controls for character move/rename/remove and line move/rename/transfer + undo + phone touch targets", { skip: unavailable || undefined, ...T }, async () => {
  const { ctx, page } = await openContext({ width: 1280, height: 900, theme: "dark", mobile: false });
  const wtTradersPath = () => path.join(wtPath(), "data/traders.json");
  const wtRelPath = () => path.join(wtPath(), "data/trader_relations.json");
  try {
    await openStorybookQuests(page, false);
    await page.locator('select[aria-label="Storybook branch"]:visible').selectOption(REVIEW_BRANCH);
    await page.getByRole("tab", { name: /^Cast/ }).click();
    await page.getByTestId("sb-cast-sheet").waitFor();

    // Select Medic (2nd trader) and move up -> verify JSON key order -> undo.
    await page.getByTestId("sb-cast-traders").getByRole("tab", { name: /Medic/ }).click();
    await page.getByTestId("sb-sheet-character-trader:medic").waitFor();
    const orderBefore = Object.keys(JSON.parse(fs.readFileSync(wtTradersPath(), "utf8")).traders);
    const medicMoveUp = page.getByTestId("sb-author-char-move-up");
    await medicMoveUp.click();
    await page.getByTestId("sb-author-result").waitFor();
    assert.match(await page.getByTestId("sb-author-result").innerText(), /Moved character "Medic" up/);
    const orderAfter = Object.keys(JSON.parse(fs.readFileSync(wtTradersPath(), "utf8")).traders);
    assert.deepEqual(orderAfter, [...orderBefore].reverse());
    await page.getByTestId("sb-author-undo").click();
    await page.waitForFunction(() => /Undone: moved character "Medic" up/.test(document.querySelector('[data-testid="sb-author-result"]')?.textContent ?? ""));

    // Rename Medic display name -> verify saved -> undo.
    await page.getByTestId("sb-author-rename-char-toggle").click();
    const renameCharForm = page.getByTestId("sb-author-rename-char-form");
    await renameCharForm.getByLabel("New display name").fill("Harbor Medic");
    await renameCharForm.getByRole("button", { name: "Save changes" }).click();
    await page.waitForFunction(() => /Updated character "Harbor Medic"/.test(document.querySelector('[data-testid="sb-author-result"]')?.textContent ?? ""));
    assert.equal(JSON.parse(fs.readFileSync(wtTradersPath(), "utf8")).traders.medic.display_name, "Harbor Medic");
    await page.getByTestId("sb-author-undo").click();
    await page.waitForFunction(() => /Undone: updated character/.test(document.querySelector('[data-testid="sb-author-result"]')?.textContent ?? ""));

    // Switching characters while Rename is open resets the form cleanly (no stale draft leak).
    await page.getByTestId("sb-author-rename-char-toggle").click();
    const draftForm = page.getByTestId("sb-author-rename-char-form");
    await draftForm.getByLabel("New display name").fill("Stale Medic Draft");
    await draftForm.getByLabel("New description").fill("Wrong description.");
    await page.getByTestId("sb-cast-traders").getByRole("tab", { name: /Broker/ }).click();
    await page.getByTestId("sb-sheet-character-trader:broker").waitFor();
    await page.getByTestId("sb-author-rename-char-form").waitFor({ state: "hidden" });
    await page.getByTestId("sb-author-rename-char-toggle").click();
    const brokerRenameForm = page.getByTestId("sb-author-rename-char-form");
    assert.equal(await brokerRenameForm.getByLabel("New display name").inputValue(), "Broker");
    assert.equal(await brokerRenameForm.getByLabel("New description").inputValue(), "Pier-side quartermaster.");
    await brokerRenameForm.getByRole("button", { name: "Cancel" }).click();
    await brokerRenameForm.waitFor({ state: "hidden" });

    // Switch to Broker (already selected; relation lines start with greeting, wary) -> reorder line -> undo.
    const brokerKeysBefore = Object.keys(JSON.parse(fs.readFileSync(wtRelPath(), "utf8")).traders.broker.lines);
    assert.deepEqual(brokerKeysBefore.slice(0, 2), ["greeting", "wary"]);
    await page.getByTestId("sb-author-move-line-down-rel:broker:greeting").click();
    await page.waitForFunction(() => /Moved line "greeting" down/.test(document.querySelector('[data-testid="sb-author-result"]')?.textContent ?? ""));
    assert.deepEqual(
      Object.keys(JSON.parse(fs.readFileSync(wtRelPath(), "utf8")).traders.broker.lines),
      ["wary", "greeting", ...brokerKeysBefore.slice(2)],
    );
    await page.getByTestId("sb-author-undo").click();
    await page.waitForFunction(() => /Undone: moved line "greeting" down/.test(document.querySelector('[data-testid="sb-author-result"]')?.textContent ?? ""));

    // Rename line key wary -> guarded -> undo.
    await page.getByTestId("sb-author-rename-line-rel:broker:wary").click();
    const renLineForm = page.getByTestId("sb-author-rename-line-form-rel:broker:wary");
    await renLineForm.getByLabel("New line id").fill("guarded");
    await renLineForm.getByRole("button", { name: "Save ID" }).click();
    await page.waitForFunction(() => /Renamed line "wary" to "guarded"/.test(document.querySelector('[data-testid="sb-author-result"]')?.textContent ?? ""));
    assert.equal(Boolean(JSON.parse(fs.readFileSync(wtRelPath(), "utf8")).traders.broker.lines.guarded), true);
    await page.getByTestId("sb-author-undo").click();
    await page.waitForFunction(() => /Undone: renamed line "wary"/.test(document.querySelector('[data-testid="sb-author-result"]')?.textContent ?? ""));

    // Move line wary -> Medic (as broker_wary) -> undo.
    await page.getByTestId("sb-author-transfer-line-rel:broker:wary").click();
    const moveLineForm = page.getByTestId("sb-author-move-line-form-rel:broker:wary");
    await moveLineForm.getByLabel("Target speaker").selectOption("medic");
    await moveLineForm.getByLabel("Destination line id").fill("broker_wary");
    await moveLineForm.getByRole("button", { name: "Move line" }).click();
    await page.waitForFunction(() => /Moved line "wary" to Medic/.test(document.querySelector('[data-testid="sb-author-result"]')?.textContent ?? ""));
    assert.equal(Boolean(JSON.parse(fs.readFileSync(wtRelPath(), "utf8")).traders.medic.lines.broker_wary), true);
    await page.getByTestId("sb-author-undo").click();
    await page.waitForFunction(() => /Undone: moved line "wary" to Medic/.test(document.querySelector('[data-testid="sb-author-result"]')?.textContent ?? ""));

    // Confirm remove shows plain-English confirmation and can be cancelled cleanly.
    await page.getByTestId("sb-author-remove-char").click();
    const confirmBox = page.getByTestId("sb-author-remove-char-confirm");
    await confirmBox.waitFor();
    assert.match(await confirmBox.innerText(), /Remove "Broker"\?/);
    await confirmBox.getByRole("button", { name: "Cancel" }).click();
    await confirmBox.waitFor({ state: "hidden" });

    // Phone viewport touch-target check (>= 44px on new controls) in a real phone context.
  } finally {
    await ctx.close();
  }
  const phone = await openContext({ width: 390, height: 844, theme: "dark", mobile: true });
  try {
    await openStorybookQuests(phone.page, true);
    await phone.page.getByRole("tab", { name: /^Cast/ }).click();
    await phone.page.getByTestId("sb-cast-sheet").waitFor();
    await phone.page.getByTestId("sb-cast-traders").getByRole("tab", { name: /Broker/ }).click();
    await phone.page.getByTestId("sb-sheet-character-trader:broker").waitFor();
    const heights = await phone.page.evaluate(() => {
      const ids = [
        "sb-author-char-move-up",
        "sb-author-char-move-down",
        "sb-author-rename-char-toggle",
        "sb-author-remove-char",
        "sb-author-move-line-down-rel:broker:greeting",
        "sb-author-rename-line-rel:broker:wary",
        "sb-author-transfer-line-rel:broker:wary",
      ];
      return ids.map((id) => {
        const el = document.querySelector(`[data-testid="${id}"]`);
        return { id, h: el ? el.getBoundingClientRect().height : 0 };
      });
    });
    for (const { id, h } of heights) {
      assert.ok(h >= 44, `phone touch target ${id} height ${h}px < 44px`);
    }
  } finally {
    await phone.ctx.close();
  }
});

test("phone 320px: header.sb-head wraps project-tabs without clipping the Storybook label", { ...T, skip: unavailable }, async () => {
  const { ctx, page } = await openContext({ width: 320, height: 568, theme: "dark", mobile: true });
  try {
    await openStorybookQuests(page, true);
    const metrics = await page.evaluate(() => {
      const head = document.querySelector("header.sb-head");
      const root = document.querySelector(".sb-root");
      const tabs = head?.querySelector(".project-tabs");
      if (!head || !root || !tabs) return null;
      const hr = head.getBoundingClientRect();
      const tr = tabs.getBoundingClientRect();
      const ts = getComputedStyle(tabs);
      const buttons = [...head.querySelectorAll("button")].filter((el) => {
        const s = getComputedStyle(el);
        return s.display !== "none" && s.visibility !== "hidden" && el.getBoundingClientRect().width > 0;
      }).map((el) => {
        const r = el.getBoundingClientRect();
        return {
          cls: el.className,
          text: el.textContent?.trim(),
          left: r.left,
          right: r.right,
          w: r.width,
          h: r.height,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
        };
      });
      return {
        vibe: document.documentElement.dataset.vibe,
        innerWidth: window.innerWidth,
        rootScrollWidth: root.scrollWidth,
        rootClientWidth: root.clientWidth,
        headScrollWidth: head.scrollWidth,
        headClientWidth: head.clientWidth,
        headRight: hr.right,
        tabsFlex: ts.flex,
        tabsScrollWidth: tabs.scrollWidth,
        tabsClientWidth: tabs.clientWidth,
        tabsRight: tr.right,
        buttons,
      };
    });
    assert.ok(metrics, "header.sb-head and .project-tabs should exist at 320px");
    assert.equal(metrics.vibe, "boring", "reproduces Normal (boring) vibe where boring.css loads");
    assert.equal(metrics.tabsFlex, "1 0 100%", `.project-tabs should span full header row at 320px, got ${metrics.tabsFlex}`);
    assert.ok(metrics.headScrollWidth <= metrics.headClientWidth, `header.sb-head overflows at 320px: scrollWidth=${metrics.headScrollWidth} clientWidth=${metrics.headClientWidth}`);
    assert.ok(metrics.headRight <= metrics.innerWidth + 0.5, `header.sb-head right=${metrics.headRight} > innerWidth=${metrics.innerWidth}`);
    assert.ok(metrics.tabsScrollWidth <= metrics.tabsClientWidth, `.project-tabs overflows at 320px: scrollWidth=${metrics.tabsScrollWidth} clientWidth=${metrics.tabsClientWidth}`);
    assert.ok(metrics.tabsRight <= metrics.headRight + 0.5, `.project-tabs right=${metrics.tabsRight} > header right=${metrics.headRight}`);
    assert.ok(metrics.rootScrollWidth <= metrics.rootClientWidth, `.sb-root overflows at 320px: scrollWidth=${metrics.rootScrollWidth} clientWidth=${metrics.rootClientWidth}`);
    const sbBtn = metrics.buttons.find((b) => b.text === "Storybook");
    assert.ok(sbBtn, "Storybook pill should be visible in header.sb-head at 320px");
    for (const b of metrics.buttons) {
      assert.ok(b.left >= -0.5 && b.right <= metrics.innerWidth + 0.5, `header button "${b.text}" (${b.cls}) clipped at 320px: [${b.left}, ${b.right}]`);
      assert.ok(b.right <= metrics.headRight + 0.5, `header button "${b.text}" (${b.cls}) overflows header at 320px: right=${b.right} > ${metrics.headRight}`);
      assert.ok(b.scrollWidth <= b.clientWidth + 1, `header button "${b.text}" label clipped at 320px: scrollWidth=${b.scrollWidth} clientWidth=${b.clientWidth}`);
      assert.ok(b.h >= 44, `header button "${b.text}" (${b.cls}) height >= 44 on phone, got ${b.h}`);
    }
  } finally {
    await ctx.close();
  }
});
