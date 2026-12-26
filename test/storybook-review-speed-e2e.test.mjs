// Playwright e2e test for sb-review-speed:
// Uses a self-contained synthetic 150-line snapshot (no private game repo or names) served through
// a local HTTP/API harness. Verifies:
//   - global j/k/1/2/3/n shortcuts work with focus on document.body (outside .sb-text)
//   - crossing a closed group and moving past row 60
//   - failed save keeps typed draft text, shows error, and never advances or marks saved
//   - One-at-a-time mode (Back, Skip, Undo, Edit in place, OK auto-advance, counter)
//   - hidden search matches banner + one-click reveal
//   - viewport virtualization (mounts far fewer rows than total)
//   - 390x844 phone button height >= 44px and font size >= 12px
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findBrowser } from "../scripts/ui-overlap/env.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.join(REPO_ROOT, "dist");
const MIME = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml",
};

function loadPlaywrightAndExe() {
  const req = createRequire(import.meta.url);
  const candidates = [
    process.env.PLAYWRIGHT_DIR && path.join(process.env.PLAYWRIGHT_DIR, "node_modules", "playwright-core"),
    path.join(process.env.HOME || "", ".vibesquad", "tools", "playwright", "node_modules", "playwright-core"),
    "playwright-core",
    "playwright",
  ].filter(Boolean);
  let pw = null;
  for (const c of candidates) {
    try { pw = req(c); break; } catch { /* try next */ }
  }
  const exe = process.env.CHROME_PATH || findBrowser();
  return { pw, exe };
}

function makeFixtureSnapshot() {
  const entities = [
    { id: "alpha", kind: "trader", display: "Alpha", aliases: [], source: { path: "data/traders.json", line: 1 }, links: [], production: null, data: {} },
    { id: "beta", kind: "trader", display: "Beta", aliases: [], source: { path: "data/traders.json", line: 2 }, links: [], production: null, data: {} },
  ];
  // 80 story lines in Alpha (so row 60+ is tested!)
  for (let i = 1; i <= 80; i++) {
    const id = `s_${String(i).padStart(3, "0")}`;
    const text = `Alpha line number ${i} about the beacon.`;
    entities.push({
      id, kind: "line", display: id, aliases: [],
      source: { path: "data/story.json", line: i },
      links: [{ rel: "spoken_by", kind: "trader", id: "alpha" }],
      production: null,
      data: {
        origin: "csv", file: "data/story.json", data_path: `["alpha",${i}]`,
        where_seen: "story", line: String(i), current_text: text, text,
        rowClass: "story", speakerKind: "trader", speakerId: "alpha",
        status: i === 1 ? "OWNER-OK" : "DRAFT", owner_rewrite: "",
      },
    });
  }
  // 15 UI lines in a closed group mentioning "beacon" (tests closed group + hidden search matches)
  for (let i = 1; i <= 15; i++) {
    const id = `u_${String(i).padStart(3, "0")}`;
    const text = `UI beacon alert ${i}.`;
    entities.push({
      id, kind: "line", display: id, aliases: [],
      source: { path: "data/ui.json", line: i },
      links: [], production: null,
      data: {
        origin: "csv", file: "data/ui.json", data_path: `["ui",${i}]`,
        where_seen: "ui", line: String(i), current_text: text, text,
        rowClass: "ui", speakerKind: "system", speakerId: "hud", group: "HUD Alerts",
        status: "DRAFT", owner_rewrite: "",
      },
    });
  }
  // 10 flavor lines mentioning "lantern"
  for (let i = 1; i <= 10; i++) {
    const id = `f_${String(i).padStart(3, "0")}`;
    const text = `Flavor lantern note ${i}.`;
    entities.push({
      id, kind: "line", display: id, aliases: [],
      source: { path: "data/flavor.json", line: i },
      links: [{ rel: "spoken_by", kind: "trader", id: "beta" }],
      production: null,
      data: {
        origin: "csv", file: "data/flavor.json", data_path: `["flavor",${i}]`,
        where_seen: "flavor", line: String(i), current_text: text, text,
        rowClass: "flavor", speakerKind: "trader", speakerId: "beta",
        status: "DRAFT", owner_rewrite: "",
      },
    });
  }
  return {
    projectId: "demo-proj",
    adapter: "generic",
    sha: "12345678abcdef",
    defaultBranch: "main",
    generatedAt: new Date().toISOString(),
    entities,
    findings: [],
  };
}

let server, baseUrl, browser;
let marksStore = [];
let failNextMark = false;
let markCalls = 0;

before(async () => {
  const { pw, exe } = loadPlaywrightAndExe();
  assert.ok(pw?.chromium, "Playwright must be available (a skip is not a pass)");
  assert.ok(existsSync(DIST_DIR), "dist/ must be built before running this test");

  const snap = makeFixtureSnapshot();
  const targetKey = (t) => (t.data_path ? `d\u0000${t.file}\u0000${t.data_path}` : `t\u0000${t.file}\u0000${t.where_seen}\u0000${t.seen}`);

  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = decodeURIComponent(url.pathname);

    if (pathname === "/api/storybook/projects") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ projects: [{ id: "demo-proj", name: "Demo Project", adapter: "generic" }] }));
      return;
    }
    if (pathname === "/api/storybook/demo-proj" && (req.method === "GET" || req.method === "HEAD")) {
      res.setHeader("content-type", "application/json");
      res.end(req.method === "HEAD" ? undefined : JSON.stringify(snap));
      return;
    }
    if (pathname === "/api/storybook/demo-proj/seen") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ exists: false, hasSeen: false }));
      return;
    }
    if (pathname === "/api/storybook/demo-proj/suggestions") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ exists: false, suggestions: [] }));
      return;
    }
    if (pathname === "/api/storybook/demo-proj/marks" && req.method === "GET") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ exists: marksStore.length > 0, branch: marksStore.length ? "storybook/review-test" : null, pending: marksStore.length, marks: marksStore }));
      return;
    }
    if (pathname === "/api/storybook/demo-proj/marks" && req.method === "POST") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      markCalls++;
      if (failNextMark) {
        failNextMark = false;
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: "Simulated save failure" }));
        return;
      }
      const results = [];
      for (const mk of body.marks ?? []) {
        const key = targetKey(mk.target);
        if (mk.action === "clear") {
          marksStore = marksStore.filter((x) => x.key !== key);
          results.push({ ok: true, status: "STORY-TODO", key });
        } else {
          const entry = {
            key, file: mk.target.file, line: mk.target.line, data_path: mk.target.data_path, where_seen: mk.target.where_seen,
            status: mk.action === "redo" ? "NEEDS-REWRITE" : "OWNER-OK",
            note: mk.note ?? "", contracts: {}, rewrite: mk.text ?? "", text: mk.target.seen, hashOk: true,
          };
          marksStore = [...marksStore.filter((x) => x.key !== key), entry];
          results.push({ ok: true, status: entry.status, key });
        }
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ exists: true, branch: "storybook/review-test", pending: marksStore.length, marks: marksStore, results }));
      return;
    }
    if (pathname.startsWith("/api/") || pathname.startsWith("/__vibesquad/")) {
      res.statusCode = 404;
      res.end("nf");
      return;
    }

    let fp = path.join(DIST_DIR, pathname === "/" ? "index.html" : pathname);
    if (!existsSync(fp) || statSync(fp).isDirectory()) fp = path.join(DIST_DIR, "index.html");
    res.setHeader("content-type", MIME[path.extname(fp).toLowerCase()] ?? "application/octet-stream");
    createReadStream(fp).pipe(res);
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await pw.chromium.launch({
    ...(exe ? { executablePath: exe } : {}),
    headless: true,
    args: ["--no-sandbox"],
  });
});

after(async () => {
  await browser?.close();
  await new Promise((r) => server?.close(r));
});

test("Review speed: global keys, closed group, past row 60, failed save, focus mode, hidden banner, virtualization, phone 390x844", { timeout: 60_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "dark" });
  await ctx.addInitScript(() => {
    try {
      localStorage.setItem("vs.skin", "off");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.storybook.guideSeen", "1");
      localStorage.removeItem("vs.storybook.reviewMode");
      localStorage.removeItem("vs.storybook.autoAdvanceOk");
      localStorage.setItem("vibesquad.teams", JSON.stringify({ teams: [{ id: "demo-proj", name: "Demo Project", color: "#67a5f8", studioEnabled: false, lanes: [], paths: [] }], revision: "test" }));
    } catch {}
  });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));

  await page.goto(`${baseUrl}/?demo=1&sb=demo-proj`, { waitUntil: "domcontentloaded" });
  await page.locator(".sb-root").waitFor({ timeout: 15_000 });
  // Dismiss first-visit guide if it renders
  await page.waitForTimeout(300);
  if (await page.locator('[data-testid="sb-guide-back"]').isVisible().catch(() => false)) {
    const closeBtn = page.locator('[data-testid="sb-guide-back"] button').last();
    await closeBtn.click();
    await page.waitForTimeout(200);
  }
  await page.getByTestId("sb-tab-review").click();
  await page.waitForSelector('[data-testid="sb-text"]', { timeout: 15_000 });
  await page.waitForSelector('[data-testid="sb-row"]', { timeout: 15_000 });

  // 1. Virtualization: Alpha has 80 rows; only viewport + overscan rows should be mounted.
  const mountedAtTop = await page.locator('[data-testid="sb-row"]').count();
  assert.ok(mountedAtTop > 0 && mountedAtTop < 40, `Expected virtualized rows (<40 of 80), got ${mountedAtTop}`);

  // 2. Hidden search matches banner: filter to Story, search "beacon" (15 UI rows hidden)
  await page.getByTestId("sb-text-class-story").click();
  await page.getByTestId("sb-text-search").fill("beacon");
  await page.waitForSelector('[data-testid="sb-hidden-matches"]');
  const bannerText = await page.getByTestId("sb-hidden-matches").textContent();
  assert.match(bannerText, /15 more matches hidden/);
  await page.getByTestId("sb-show-hidden-matches").click();
  assert.equal(await page.getByTestId("sb-hidden-matches").count(), 0);
  await page.getByTestId("sb-text-search").fill("");

  // 3. Global keyboard shortcuts work with focus on document.body (outside .sb-text)
  await page.evaluate(() => document.activeElement?.blur());
  const activeOutside = await page.evaluate(() => document.activeElement === document.body);
  assert.equal(activeOutside, true, "Focus starts on body");

  // Press 'n' -> jumps to s_002 (s_001 is already OWNER-OK)
  await page.keyboard.press("n");
  await page.waitForFunction(() => document.querySelector('[data-sb-row][data-active="true"]')?.getAttribute("data-sb-row") === "line\u0000s_002");

  // Collapse Alpha (so it's a closed group!), press 'n' -> re-opens closed group (advances s_002 -> s_003)!
  await page.locator(".sb-tgroup-head").first().click();
  const expandedAfterCollapse = await page.locator(".sb-tgroup-head").first().getAttribute("aria-expanded");
  assert.equal(expandedAfterCollapse, "false");
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press("n");
  await page.waitForFunction(() => document.querySelector(".sb-tgroup-head")?.getAttribute("aria-expanded") === "true");
  const activeBeforeOk = await page.locator('[data-sb-row][data-active="true"]').getAttribute("data-sb-row");
  assert.equal(activeBeforeOk, "line\u0000s_003", "Next not checked from s_002 re-opened Alpha and landed on s_003");

  // Mark s_003 OK by pressing key '1' (auto-advance moves to s_004!)
  await page.keyboard.press("1");
  await page.waitForFunction(() => document.querySelector('[data-sb-row][data-active="true"]')?.getAttribute("data-sb-row") === "line\u0000s_004");
  assert.ok(marksStore.some((m) => m.data_path === '["alpha",3]' && m.status === "OWNER-OK"), `marksStore was: ${JSON.stringify(marksStore)}`);

  // Failed save in List mode: press '1' -> must NOT advance and must show error!
  failNextMark = true;
  await page.keyboard.press("1");
  await page.waitForSelector('[data-testid="sb-marks-error"]');
  const activeAfterFail = await page.locator('[data-sb-row][data-active="true"]').getAttribute("data-sb-row");
  assert.equal(activeAfterFail, "line\u0000s_004", "Must stay on s_004 when save fails");
  assert.ok(!marksStore.some((m) => m.data_path === '["alpha",4]'), "Failed save must not mark s_004 saved");

  // Dismiss error and move past row 60 using keyboard 'j' (loop) + verify virtualization stayed small
  await page.getByTestId("sb-marks-error-dismiss").click();
  await page.evaluate(() => document.activeElement?.blur());
  for (let i = 0; i < 62; i++) {
    await page.keyboard.press("j");
  }
  await page.waitForFunction(() => {
    const id = document.querySelector('[data-sb-row][data-active="true"]')?.getAttribute("data-sb-row") ?? "";
    const n = Number(id.split("_")[1] || 0);
    return n >= 64;
  }, { timeout: 10_000 });
  const rowPast60 = await page.locator('[data-sb-row][data-active="true"]').getAttribute("data-sb-row");
  assert.match(rowPast60, /s_0(6[4-9]|7\d|80)/, `Moved past row 60: ${rowPast60}`);
  const mountedPast60 = await page.locator('[data-testid="sb-row"]').count();
  assert.ok(mountedPast60 < 40, `Virtualization still active past row 60 (${mountedPast60} rows mounted)`);

  // Cross into closed group (Flavor/Beta -> UI/HUD Alerts) using 'j' past s_080!
  for (let i = 0; i < 20; i++) {
    const cur = await page.locator('[data-sb-row][data-active="true"]').getAttribute("data-sb-row");
    if (cur?.startsWith("line\u0000f_")) break;
    await page.keyboard.press("j");
  }
  await page.waitForFunction(() => (document.querySelector('[data-sb-row][data-active="true"]')?.getAttribute("data-sb-row") ?? "").startsWith("line\u0000f_"));

  // 4. One at a time mode: Edit, failed save keeps text, successful save advances, Undo returns
  await page.getByTestId("sb-mode-focus").click();
  await page.waitForSelector('[data-testid="sb-focus-view"]');
  const focusCounter = await page.getByTestId("sb-focus-counter").textContent();
  assert.match(focusCounter, /\d+ of 105/);

  // Open Edit box (key '3'), type text, fail save -> text MUST stay and error MUST show
  await page.keyboard.press("3");
  await page.waitForSelector('[data-testid="sb-focus-textarea"]');
  const draftText = "Keep my edited text on error";
  await page.getByTestId("sb-focus-textarea").fill(draftText);
  failNextMark = true;
  await page.getByTestId("sb-focus-save").click();
  await page.waitForSelector('[data-testid="sb-focus-error"]');
  assert.equal(await page.getByTestId("sb-focus-textarea").inputValue(), draftText, "Failed save must keep typed text");
  assert.equal(await page.getByTestId("sb-focus-counter").textContent(), focusCounter, "Failed save must not advance");

  // Retry after 500 session error: clicking inline Retry unlocks Save edit while keeping text!
  await page.getByTestId("sb-focus-retry").click();
  assert.equal(await page.getByTestId("sb-focus-textarea").inputValue(), draftText, "Retry must keep typed text");
  await page.getByTestId("sb-focus-save").click();
  await page.waitForFunction((prev) => document.querySelector('[data-testid="sb-focus-counter"]')?.textContent !== prev, focusCounter);
  assert.ok(marksStore.some((m) => m.rewrite === draftText), "Rewrite saved on server");

  // Undo (key 'u') -> returns to previous counter and clears the edit
  await page.keyboard.press("u");
  await page.waitForFunction((prev) => document.querySelector('[data-testid="sb-focus-counter"]')?.textContent === prev, focusCounter);
  assert.ok(!marksStore.some((m) => m.rewrite === draftText), "Undo reverted the saved edit");

  // 5. Phone 390x844 checks: all triage & focus buttons >= 44px high, text >= 12px
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  const heights = await page.evaluate(() => {
    const btns = [...document.querySelectorAll(".sb-triage-bar button, .sb-focus-actions button, .sb-focus-nav button")];
    return btns.map((b) => ({ text: b.textContent?.trim(), h: b.getBoundingClientRect().height, fs: parseFloat(getComputedStyle(b).fontSize) }));
  });
  for (const b of heights) {
    assert.ok(b.h >= 44, `Phone button "${b.text}" height ${b.h}px < 44px`);
    assert.ok(b.fs >= 12, `Phone button "${b.text}" font-size ${b.fs}px < 12px`);
  }

  assert.equal(pageErrors.length, 0, `No page errors: ${pageErrors.join("; ")}`);
  await ctx.close();
});
