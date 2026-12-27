// @desk F1 e2e (docs/PLAN_DESK_DD_FILTER.md Done-check):
// Drives the built app in Playwright at 1920x1080 and 3200x1800@1.2, dark and light,
// on a 5-project demo (3 awake, 2 in an asleep Backlog folder).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, findBrowser, resolvePlaywright, browserSkipReason, shotsDir, cleanupShotsDir, withBrowserSession, closeServer } from "../scripts/ui-overlap/env.mjs";

let pw, exe, unavailable;
const SHOTS_DIR = shotsDir("desk-f1");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };

const FOLDERS = [{ name: "Backlog", asleep: true }];
const TEAMS = [
  { id: "vibesquad", name: "VibeSquad", color: "#58a6ff", paths: [], lanes: [{ id: "vibesquad", name: "Hub", hub: true }, { id: "desk", name: "Desk", code: "desk" }] },
  { id: "efi", name: "Main Game Project", color: "#a371f7", paths: [], lanes: [{ id: "efi", name: "Hub", hub: true }, { id: "quests", name: "Quests", code: "qst" }] },
  { id: "site", name: "Site", color: "#3fb950", paths: [], lanes: [{ id: "site", name: "Hub", hub: true }, { id: "polish", name: "Polish", code: "pol" }] },
  { id: "forework", name: "Forework", color: "#d29922", folder: "Backlog", paths: [], lanes: [{ id: "forework", name: "Hub", hub: true }, { id: "core", name: "Core", code: "cor" }] },
  { id: "sbb", name: "SBB", color: "#f85149", folder: "Backlog", paths: [], lanes: [{ id: "sbb", name: "Hub", hub: true }, { id: "net", name: "Net", code: "net" }] },
];

let state;
function resetBackend() {
  const now = Date.now();
  const m = (mins) => now - mins * 60_000;
  const iso = (mins) => new Date(m(mins)).toISOString();
  state = {
    items: [
      { id: "ny-f1-01", source: "log", squad: "vibesquad", squadName: "VibeSquad", lane: "desk", askerId: "a-vs-1", asker: { id: "a-vs-1", title: "Desk · Lead 2", live: true }, ask: "Ship project filter pills on Decision Desk?", decides: "Adds Awake/All presets and per-project toggles", lean: "Yes, ship F1", alts: ["Hold"], kind: "yesno", structured: true, ts: m(90) },
      { id: "ny-f1-02", source: "log", squad: "vibesquad", squadName: "VibeSquad", lane: "desk", askerId: "a-vs-2", asker: { id: "a-vs-2", title: "Desk · Lead 2", live: true }, ask: "Publish v1.15.0 beta build", decides: "Pushes installer to testers", lean: "", alts: [], kind: "offscreen", structured: true, ts: m(80) },
      { id: "ny-f1-03", source: "log", squad: "efi", squadName: "Main Game Project", lane: "quests", askerId: "a-efi-1", asker: { id: "a-efi-1", title: "Quests · Lead 1", live: true }, ask: "Keep daily bounty resets at 00:00 UTC?", decides: "Quest rollover time", lean: "Keep 00:00 UTC", alts: ["Local midnight"], kind: "yesno", structured: true, ts: m(70) },
      { id: "ny-f1-04", source: "log", squad: "site", squadName: "Site", lane: "polish", askerId: "a-site-1", asker: { id: "a-site-1", title: "Polish · Lead 1", live: true }, ask: "Which CDN cache TTL (seconds) for hero images?", decides: "Asset freshness on landing page", lean: "", alts: [], kind: "answer", structured: true, ts: m(60) },
      { id: "ny-f1-05", source: "log", squad: "forework", squadName: "Forework", lane: "core", askerId: "a-fw-1", asker: { id: "a-fw-1", title: "Core · Lead 1", live: true }, ask: "Archive Forework prototype branches?", decides: "Cleans up dormant branches", lean: "Archive", alts: ["Keep"], kind: "yesno", structured: true, ts: m(50) },
      { id: "ny-f1-06", source: "log", squad: "forework", squadName: "Forework", lane: "core", askerId: "a-fw-2", asker: { id: "a-fw-2", title: "Core · Lead 1", live: true }, ask: "Renew Forework staging domain", decides: "Keeps staging URL active", lean: "", alts: [], kind: "offscreen", structured: true, ts: m(40) },
      { id: "ny-f1-07", source: "log", squad: "sbb", squadName: "SBB", lane: "net", askerId: "a-sbb-1", asker: { id: "a-sbb-1", title: "Net · Lead 1", live: true }, ask: "Switch SBB relay to QUIC transport?", decides: "Relay protocol for dormant prototype", lean: "Defer", alts: ["Try QUIC"], kind: "yesno", structured: true, ts: m(30) },
    ],
    logs: {
      vibesquad: [{ ts: iso(15), lane: "desk", agent: "Desk · Lead 2", type: "done", text: "Decision Desk F1 ready", refs: [] }],
      efi: [{ ts: iso(20), lane: "quests", agent: "Quests · Lead 1", type: "done", text: "Bounty tracker updated", refs: [] }],
      site: [{ ts: iso(25), lane: "polish", agent: "Polish · Lead 1", type: "decision", text: "Compressed hero assets", refs: [] }],
      forework: [{ ts: iso(35), lane: "core", agent: "Core · Lead 1", type: "done", text: "Prototype frozen for Backlog", refs: [] }],
      sbb: [{ ts: iso(45), lane: "net", agent: "Net · Lead 1", type: "done", text: "Paused relay benchmark", refs: [] }],
    },
  };
}

before(() => {
  pw = resolvePlaywright({ npx: false });
  exe = findBrowser();
  const why = browserSkipReason({ pw, exe });
  if (why) { unavailable = why; return; }
  mkdirSync(SHOTS_DIR, { recursive: true });
});

after(() => {
  cleanupShotsDir(SHOTS_DIR);
});

// Per-test mock server; withBrowserSession owns ensureDist, Chromium and server teardown (bounded, abort-safe).
async function serveDemo() {
  const dist = path.join(REPO_ROOT, "dist");
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = decodeURIComponent(u.pathname);
    if (pathname === "/api/teams" && req.method === "GET") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ teams: TEAMS, folders: FOLDERS, revision: "f1-demo" }));
      return;
    }
    if (pathname === "/__vibesquad/decisions" && req.method === "GET") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, items: state.items, count: state.items.length, agentsOk: true, generatedAt: new Date().toISOString() }));
      return;
    }
    if (pathname === "/__vibesquad/proposals/find" && req.method === "GET") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, items: [] })); // A4: Decide asks for pending proposals; none in this fixture
      return;
    }
    if (pathname === "/__vibesquad/log" && req.method === "GET") {
      const team = u.searchParams.get("team") || "";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(state.logs[team] ?? []));
      return;
    }
    let fp = path.join(dist, pathname === "/" ? "index.html" : pathname);
    if (!existsSync(fp) || statSync(fp).isDirectory()) { res.statusCode = 404; res.end("nf"); return; }
    res.setHeader("content-type", MIME[path.extname(fp).toLowerCase()] ?? "application/octet-stream");
    createReadStream(fp).on("error", () => { res.statusCode = 404; res.end(); }).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}`, close: () => closeServer(server) };
}

function withDesk(t, cfg, fn) {
  return withBrowserSession({ signal: t.signal, workTimeoutMs: 360_000, chromium: pw.chromium, exe, serve: serveDemo, stepTimeoutMs: 30_000 }, async ({ baseUrl, step, openPage }) => {
    const { page, errs } = await openDesk({ openPage, step, baseUrl }, cfg);
    return step(`drive ${cfg.name ?? "desk"}`, () => fn(page, errs), 120_000);
  });
}

async function openDesk({ openPage, step, baseUrl }, { theme, width, height, dpr = 1 }) {
  const initScript = `try{ localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); const p=JSON.parse(localStorage.getItem("vs.prefs.v1")||"{}"); localStorage.setItem("vs.prefs.v1", JSON.stringify({...p,"app.theme":"${theme}"})); }catch{}`;
  const errs = [];
  const { context, page } = await openPage({
    label: "openDesk",
    contextOptions: { viewport: { width, height }, deviceScaleFactor: dpr, colorScheme: theme },
    initScript,
    routes: null,
    url: null,
  });
  page.on("pageerror", (e) => errs.push(String(e)));
  await step("openDesk: goto", () => page.goto(`${baseUrl}/?demo=`, { waitUntil: "domcontentloaded" }));
  await step("openDesk: Decide", () => page.getByTestId("boring-decisions-nav").click());
  await step("openDesk: ready", () => waitDeskReady(page));
  return { context, page, errs };
}

// Pills render before the decisions fetch resolves, so a fixed sleep raced it under load: wait for the
// One Decide heading count to leave the checking/unknown state instead.
async function waitDeskReady(page) {
  await page.waitForSelector('[data-testid="boring-decision-pills-on-hold"]', { timeout: 20000 });
  await page.waitForFunction(() => {
    const t = document.querySelector('[data-testid="one-decide-count"]')?.textContent ?? "";
    return /^\d+ asks? need/.test(t);
  }, null, { timeout: 20000 });
}

for (const cfg of [
  { name: "dark-1920", theme: "dark", width: 1920, height: 1080, dpr: 1, fullDrive: true },
  { name: "light-1920", theme: "light", width: 1920, height: 1080, dpr: 1, fullDrive: false },
  { name: "dark-3200", theme: "dark", width: 3200, height: 1800, dpr: 1.2, fullDrive: false },
  { name: "light-3200", theme: "light", width: 3200, height: 1800, dpr: 1.2, fullDrive: false },
]) {
  test(`F1 Done-check (${cfg.name}): 5-project demo (2 asleep) filter pills`, async (t) => {
    if (unavailable) { t.skip(unavailable); return; }
    resetBackend();
    await withDesk(t, cfg, async (page, errs) => {
      // 1. Asleep pills are dimmed and OFF; their items are absent from all 3 sections
      assert.equal(await page.locator('[data-testid="boring-decision-pills-on-hold"] .boring-decision-pill-group-label').textContent(), "Asleep");
      for (const [id, name, count] of [
        ["forework", "Forework", 2],
        ["sbb", "SBB", 1],
      ]) {
        const pill = page.locator(`[data-testid="boring-decision-pills-on-hold"] [data-testid="boring-decision-pill-${id}"]`);
        assert.equal(await pill.count(), 1, `${id} sits in Asleep group`);
        assert.equal(await pill.getAttribute("aria-pressed"), "false", `${id} defaults OFF`);
        assert.equal(await pill.getAttribute("aria-label"), `${name}, ${count} open`, `${id} has accessible label`);
        assert.equal(await pill.getAttribute("title"), "In an asleep folder. Click to show anyway.", `${id} has asleep tooltip`);
        assert.equal(await pill.evaluate((el) => getComputedStyle(el).borderTopStyle), "dashed", `${id} is dimmed/dashed when OFF`);
      }
      for (const [id, name, count] of [
        ["vibesquad", "VibeSquad", 2],
        ["efi", "Main Game Project", 1],
        ["site", "Site", 1],
      ]) {
        const pill = page.locator(`[data-testid="boring-decision-pill-${id}"]`);
        assert.equal(await pill.getAttribute("aria-pressed"), "true", `${id} defaults ON`);
        assert.equal(await pill.getAttribute("aria-label"), `${name}, ${count} open`, `${id} has accessible label`);
      }
      assert.equal(await page.locator('[data-testid="boring-decision-squad-forework"]').count(), 0, "forework absent from feed");
      assert.equal(await page.locator('[data-testid="boring-decision-squad-sbb"]').count(), 0, "sbb absent from feed");
      assert.equal(await page.locator('[data-testid="boring-decision-offscreen-ny-f1-06"]').count(), 0, "forework absent from off-screen strip");
      assert.equal(await page.locator('[data-testid="boring-decision-strip-squad-forework"]').count(), 0, "forework absent from status rail");
      assert.equal(await page.locator('[data-testid="boring-decision-strip-squad-sbb"]').count(), 0, "sbb absent from status rail");
      assert.equal(await page.locator('[data-testid="one-decide-count"]').textContent(), "4 asks need you", "One Decide heading counts awake asks");
      assert.equal(await page.locator('[data-testid="boring-decisions-nav-count"]').textContent(), "· 4", "Decide badge matches awake ask count");

      // Capture viewport screenshot at the needed size only
      await page.screenshot({ path: path.join(SHOTS_DIR, `${cfg.name}.png`), fullPage: false });

      if (cfg.fullDrive) {
        // 2. Toggle 3 projects (site OFF, forework ON, sbb ON -> visible = vibesquad, efi, forework, sbb) and reload
        await page.locator('[data-testid="boring-decision-pill-site"]').click();
        await page.locator('[data-testid="boring-decision-pill-forework"]').click();
        await page.locator('[data-testid="boring-decision-pill-sbb"]').click();
        assert.equal(await page.locator('[data-testid="boring-decision-squad-site"]').count(), 0);
        assert.equal(await page.locator('[data-testid="boring-decision-squad-forework"]').count(), 1);
        assert.equal(await page.locator('[data-testid="boring-decision-offscreen-ny-f1-06"]').count(), 1);
        assert.equal(await page.locator('[data-testid="boring-decision-strip-squad-sbb"]').count(), 1);
        assert.equal(await page.locator('[data-testid="boring-decisions-nav-count"]').textContent(), "· 4", "Decide badge stays at awake ask count across pill toggles");
        assert.equal(await page.evaluate(() => location.search), "?demo=&view=decisions", "filter is not in the URL");

        await page.reload({ waitUntil: "domcontentloaded" });
        await waitDeskReady(page);
        assert.equal(await page.locator('[data-testid="boring-decision-pill-site"]').getAttribute("aria-pressed"), "false");
        assert.equal(await page.locator('[data-testid="boring-decision-pill-forework"]').getAttribute("aria-pressed"), "true");
        assert.equal(await page.locator('[data-testid="boring-decision-pill-sbb"]').getAttribute("aria-pressed"), "true");
        assert.equal(await page.locator('[data-testid="boring-decision-squad-site"]').count(), 0);
        assert.equal(await page.locator('[data-testid="boring-decision-squad-forework"]').count(), 1);
        assert.equal(await page.locator('[data-testid="boring-decision-offscreen-ny-f1-06"]').count(), 1);
        assert.equal(await page.locator('[data-testid="boring-decision-strip-squad-sbb"]').count(), 1);
        assert.equal(await page.locator('[data-testid="boring-decisions-nav-count"]').textContent(), "· 4", "Decide badge stays synced after reload");

        // 3. All & Active presets
        await page.locator('[data-testid="boring-decision-preset-all"]').click();
        assert.equal(await page.locator('[data-testid="boring-decision-pill-site"]').getAttribute("aria-pressed"), "true");
        assert.equal(await page.locator('[data-testid="boring-decision-squad-site"]').count(), 1);
        assert.equal(await page.locator('[data-testid="boring-decision-squad-forework"]').count(), 1);
        assert.equal(await page.locator('[data-testid="boring-decision-squad-sbb"]').count(), 1);
        assert.equal(await page.locator('[data-testid="boring-decision-offscreen-ny-f1-06"]').count(), 1);
        assert.equal(await page.locator('[data-testid="boring-decisions-nav-count"]').textContent(), "· 4", "Decide badge stays at awake ask count on All preset");
        await page.locator('[data-testid="boring-decision-preset-active"]').click();
        assert.equal(await page.locator('[data-testid="boring-decision-pill-forework"]').getAttribute("aria-pressed"), "false");
        assert.equal(await page.locator('[data-testid="boring-decision-pill-sbb"]').getAttribute("aria-pressed"), "false");
        assert.equal(await page.locator('[data-testid="boring-decision-squad-forework"]').count(), 0);
        assert.equal(await page.locator('[data-testid="boring-decision-squad-sbb"]').count(), 0);
        assert.equal(await page.locator('[data-testid="boring-decision-offscreen-ny-f1-06"]').count(), 0);
        assert.equal(await page.locator('[data-testid="boring-decisions-nav-count"]').textContent(), "· 4", "Decide badge stays at awake ask count on Active preset");

        // 4. Stage an answer, hide its project -> "+1 in other projects (Project)" + pill dot; unhide -> answer intact
        await page.locator('[data-testid="boring-decision-lean-ny-f1-01"]').click();
        assert.equal(await page.locator('[data-testid="boring-decision-send-btn"]').textContent(), "Send 1 answer");
        await page.locator('[data-testid="boring-decision-pill-vibesquad"]').click();
        const sendBtn = page.locator('[data-testid="boring-decision-send-btn"]');
        assert.equal(await sendBtn.textContent(), "Send 0 answers · +1 in other projects (VibeSquad)");
        assert.equal(await sendBtn.getAttribute("title"), "1 staged answer hidden in: VibeSquad");
        assert.equal(await sendBtn.isDisabled(), true, "0 visible answers keeps Send disabled");
        assert.equal(await page.locator('[data-testid="boring-decision-pill-staged-dot-vibesquad"]').count(), 1, "hidden staged pill shows dot");
        assert.equal(await page.locator('[data-testid="boring-decision-pill-vibesquad"]').getAttribute("title"), "1 staged answer hidden");
        assert.equal(await page.locator('[data-testid="boring-decisions-nav-count"]').textContent(), "· 4", "Decide badge stays at awake ask count when vibesquad hidden");

        // Stage a visible answer too -> "Send 1 answer · +1 in other projects (VibeSquad)"
        await page.locator('[data-testid="boring-decision-lean-ny-f1-03"]').click();
        assert.equal(await sendBtn.textContent(), "Send 1 answer · +1 in other projects (VibeSquad)");
        assert.equal(await sendBtn.isDisabled(), false);

        // Hide efi as well -> "+2 in other projects (VibeSquad, Main Game Project)" with dots on both pills
        await page.locator('[data-testid="boring-decision-pill-efi"]').click();
        assert.equal(await sendBtn.textContent(), "Send 0 answers · +2 in other projects (VibeSquad, Main Game Project)");
        assert.equal(await sendBtn.getAttribute("title"), "2 staged answers hidden in: VibeSquad, Main Game Project");
        assert.equal(await page.locator('[data-testid="boring-decision-pill-staged-dot-efi"]').count(), 1, "second hidden staged pill shows dot");

        // Unhide both -> staged leans intact, dots & hidden note disappear
        await page.locator('[data-testid="boring-decision-pill-efi"]').click();
        await page.locator('[data-testid="boring-decision-pill-vibesquad"]').click();
        assert.equal(await page.locator('[data-testid="boring-decision-lean-ny-f1-01"]').getAttribute("aria-pressed"), "true", "staged answer survived toggle");
        assert.equal(await sendBtn.textContent(), "Send 2 answers");
        assert.equal(await sendBtn.getAttribute("title"), null);
        assert.equal(await page.locator('[data-testid="boring-decision-pill-staged-dot-vibesquad"]').count(), 0);
        assert.equal(await page.locator('[data-testid="boring-decision-pill-staged-dot-efi"]').count(), 0);
        assert.equal(await page.locator('[data-testid="boring-decisions-nav-count"]').textContent(), "· 4", "Decide badge stays at awake ask count when vibesquad unhidden");
      }

      assert.deepEqual(errs, [], `no pageerrors: ${errs.join("; ")}`);
    });
  });
}

test("F1 Done-check (on-hold only): hidden decisions are excluded and the empty state offers Show all", async (t) => {
  if (unavailable) { t.skip(unavailable); return; }
  resetBackend();
  state.items = state.items.filter((i) => i.squad === "forework" || i.squad === "sbb");
  await withDesk(t, { name: "on-hold-only", theme: "dark", width: 1920, height: 1080, dpr: 1 }, async (page, errs) => {
    assert.equal(await page.locator('[data-testid="boring-decisions-nav-count"]').textContent(), "· 0", "Decide badge is 0 when all decisions are asleep");
    assert.equal(await page.locator('[data-testid="one-decide-count"]').textContent(), "0 asks need you", "One Decide heading is 0 when all decisions are asleep");
    const emptyText = await page.locator('[data-testid="boring-decision-empty"]').textContent();
    assert.match(emptyText ?? "", /3 items hidden by the filter/, "empty state reports hidden count");
    const showAll = page.locator('[data-testid="boring-decision-empty-show-all"]');
    assert.equal(await showAll.textContent(), "Show all");

    await showAll.click();
    assert.equal(await page.locator('[data-testid="boring-decisions-nav-count"]').textContent(), "· 0", "Decide badge stays at awake ask count after Show all");
    assert.equal(await page.locator('[data-testid="boring-decision-squad-forework"]').count(), 1);
    assert.equal(await page.locator('[data-testid="boring-decision-squad-sbb"]').count(), 1);
    assert.equal(await page.locator('[data-testid="boring-decision-offscreen-ny-f1-06"]').count(), 1);
    assert.equal(await page.locator('[data-testid="boring-decision-empty"]').count(), 0);
    assert.deepEqual(errs, [], `no pageerrors: ${errs.join("; ")}`);
  });
});
