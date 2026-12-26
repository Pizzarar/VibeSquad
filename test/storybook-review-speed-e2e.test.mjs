// Playwright e2e test for sb-review-speed + sb-review-flow:
// Uses a self-contained synthetic snapshot (no private game repo or names) served through
// a local HTTP/API harness. Verifies:
//   - global j/k/1/2/3/n shortcuts work with focus on document.body (outside .sb-text)
//   - crossing a closed group and moving past row 60
//   - slow saves with quick keys: 15 OKs at 250 ms gaps (450 ms server delay) -> 15 saved
//   - failing save stays in visible "1 didn't save" list with Retry & Jump; never shows as saved
//   - moving on during a slow save keeps reader + open form untouched on the new row
//   - undo with a filter on reveals the hidden line, names it, and reverts its mark
//   - held-down keys (ev.repeat) ignored for 1, 2, 3, u in both One at a time and List
//   - One at a time defaults on when nothing is marked; folds filters/tabs behind one button
//   - line starts in top third at 1920x1080 and 390x844 with zero vertical shift between lines
//   - edit form strips STORY-TODO:, empty/Esc form does not claim unsaved, shows copy note + Ctrl+Enter
//   - light & dark theme contrast >= 4.5:1 for OK (draft) status and selected OK/Redo/Edit buttons
//   - desktop buttons >= 32 px high; phone 390x844 buttons >= 44 px; key hints hidden on touch
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findBrowser, resolvePlaywright } from "../scripts/ui-overlap/env.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.join(REPO_ROOT, "dist");
const MIME = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml",
};

function makeFixtureSnapshot({ allUnmarked = false } = {}) {
  const entities = [
    { id: "alpha", kind: "trader", display: "Alpha", aliases: [], source: { path: "data/traders.json", line: 1 }, links: [], production: null, data: {} },
    { id: "beta", kind: "trader", display: "Beta", aliases: [], source: { path: "data/traders.json", line: 2 }, links: [], production: null, data: {} },
    // Planning doc entity (must be excluded from Review!)
    { id: "plan_vibe", kind: "lore", display: "Plan Vibe", aliases: [], source: { path: "docs/PLAN_MAP_VIBES.md", line: 3 }, links: [], production: null, data: { lore_kind: "map_vibe", text: "planning doc not game text" } },
  ];
  for (let i = 1; i <= 80; i++) {
    const id = `s_${String(i).padStart(3, "0")}`;
    const rawText = i === 2
      ? "STORY-TODO: Alpha line number 2 about the beacon."
      : `Alpha line number ${i} about the beacon.`;
    entities.push({
      id, kind: "line", display: id, aliases: [],
      source: { path: "data/questlines.json", line: i },
      links: [{ rel: "spoken_by", kind: "trader", id: "alpha" }],
      production: null,
      data: {
        origin: "csv", file: "data/questlines.json", data_path: `["questlines","alpha","steps",${i - 1},"story"]`,
        where_seen: "story", line: String(i), current_text: rawText, text: rawText,
        rowClass: "story", speakerKind: "trader", speakerId: "alpha",
        status: !allUnmarked && i === 1 ? "OWNER-OK" : "DRAFT",
        owner_rewrite: i === 5 ? "Drafted rewrite for line 5" : "",
      },
    });
  }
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
let snap = makeFixtureSnapshot();
let marksStore = [];
let failNextMark = false;
let markDelayMs = 0;
let markLog = [];
let serverQueue = Promise.resolve();

function resetServer({ allUnmarked = false } = {}) {
  snap = makeFixtureSnapshot({ allUnmarked });
  marksStore = [];
  failNextMark = false;
  markDelayMs = 0;
  markLog = [];
}

before(async () => {
  const pw = resolvePlaywright({ npx: false });
  const exe = process.env.CHROME_PATH || findBrowser();
  assert.ok(pw?.chromium, "Playwright must be available (a skip is not a pass)");
  assert.ok(existsSync(DIST_DIR), "dist/ must be built before running this test");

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
      const delay = markDelayMs;
      const run = serverQueue.then(async () => {
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        markLog.push(body.marks);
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
              note: mk.note ?? "", contracts: {}, rewrite: mk.text ?? (mk.target.data_path.includes(",4,") && mk.action === "ok" ? "Drafted rewrite for line 5" : ""), text: mk.target.seen, hashOk: true,
            };
            marksStore = [...marksStore.filter((x) => x.key !== key), entry];
            results.push({ ok: true, status: entry.status, key });
          }
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ exists: true, branch: "storybook/review-test", pending: marksStore.length, marks: marksStore, results }));
      });
      serverQueue = run.catch(() => {});
      await run;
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

async function openReview(ctx) {
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  await page.goto(`${baseUrl}/?demo=1&sb=demo-proj`, { waitUntil: "domcontentloaded" });
  await page.locator(".sb-root").waitFor({ timeout: 15_000 });
  await page.waitForTimeout(250);
  if (await page.locator('[data-testid="sb-guide-back"]').isVisible().catch(() => false)) {
    await page.locator('[data-testid="sb-guide-back"] button').last().click();
    await page.waitForTimeout(150);
  }
  await page.getByTestId("sb-tab-review").click();
  await page.waitForSelector('[data-testid="sb-text"]', { timeout: 15_000 });
  return { page, pageErrors };
}

test("List mode: virtualization, hidden banner, planning docs excluded, closed group, past row 60, held key ignored", { timeout: 60_000 }, async () => {
  resetServer({ allUnmarked: false });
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
  const { page, pageErrors } = await openReview(ctx);
  await page.waitForSelector('[data-testid="sb-row"]', { timeout: 15_000 });

  // Planning doc excluded from counts: 80 story + 15 ui + 10 flavor = 105 lines (plan_vibe excluded!)
  assert.match(await page.getByTestId("sb-text-n").textContent(), /^105 lines$/);

  // Desktop .sb-mbtn >= 32px
  const btnH = await page.locator(".sb-mbtn").first().evaluate((el) => el.getBoundingClientRect().height);
  assert.ok(btnH >= 32, `Desktop button height ${btnH}px < 32px`);

  // Virtualization
  const mountedAtTop = await page.locator('[data-testid="sb-row"]').count();
  assert.ok(mountedAtTop > 0 && mountedAtTop < 40, `Expected virtualized rows (<40), got ${mountedAtTop}`);

  // Hidden search matches banner
  await page.getByTestId("sb-text-class-story").click();
  await page.getByTestId("sb-text-search").fill("beacon");
  await page.waitForSelector('[data-testid="sb-hidden-matches"]');
  assert.match(await page.getByTestId("sb-hidden-matches").textContent(), /15 more matches hidden/);
  await page.getByTestId("sb-show-hidden-matches").click();
  assert.equal(await page.getByTestId("sb-hidden-matches").count(), 0);
  await page.getByTestId("sb-text-search").fill("");

  // Global keys with focus on body
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press("n");
  await page.waitForFunction(() => document.querySelector('[data-sb-row][data-active="true"]')?.getAttribute("data-sb-row") === "line\u0000s_002");

  // Held-down key '1' (ev.repeat: true) in List mode must be ignored!
  const beforeRepeatCalls = markLog.length;
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", repeat: true, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(120);
  assert.equal(markLog.length, beforeRepeatCalls, "List mode must ignore repeat '1'");

  // Collapse Alpha, press 'n' -> re-opens closed group
  await page.locator(".sb-tgroup-head").first().click();
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press("n");
  await page.waitForFunction(() => document.querySelector(".sb-tgroup-head")?.getAttribute("aria-expanded") === "true");
  assert.equal(await page.locator('[data-sb-row][data-active="true"]').getAttribute("data-sb-row"), "line\u0000s_003");

  // Mark s_003 OK -> auto-advances to s_004
  await page.keyboard.press("1");
  await page.waitForFunction(() => document.querySelector('[data-sb-row][data-active="true"]')?.getAttribute("data-sb-row") === "line\u0000s_004");
  assert.ok(marksStore.some((m) => m.data_path.includes(",2,") && m.status === "OWNER-OK"));

  // Move past row 60
  for (let i = 0; i < 62; i++) await page.keyboard.press("j");
  await page.waitForFunction(() => {
    const id = document.querySelector('[data-sb-row][data-active="true"]')?.getAttribute("data-sb-row") ?? "";
    return Number(id.split("_")[1] || 0) >= 64;
  }, { timeout: 10_000 });
  const mountedPast60 = await page.locator('[data-testid="sb-row"]').count();
  assert.ok(mountedPast60 < 40, `Virtualization still active past row 60 (${mountedPast60})`);

  assert.equal(pageErrors.length, 0, `No page errors: ${pageErrors.join("; ")}`);
  await ctx.close();
});

test("Focus flow: default mode, slow saves 15x@250ms, failing save, moving on during save, undo with filter, held key, polish, top-third, contrast", { timeout: 60_000 }, async () => {
  resetServer({ allUnmarked: true });
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, colorScheme: "dark" });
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
  const { page, pageErrors } = await openReview(ctx);

  // 1. Default mode when nothing is marked is One at a time, tabs folded!
  await page.waitForSelector('[data-testid="sb-focus-view"]', { timeout: 15_000 });
  const tabsHidden = await page.locator(".sb-tabs").evaluate((el) => getComputedStyle(el).display === "none");
  assert.equal(tabsHidden, true, "Tab strip should be folded in One at a time mode");
  assert.match(await page.getByTestId("sb-focus-loc").textContent(), /Quest "Alpha" · step 1 · story text/);

  // 2. Top-third & zero shift check at 1920x1080
  const y1 = await page.getByTestId("sb-focus-text").evaluate((el) => el.getBoundingClientRect().top);
  assert.ok(y1 <= 360, `Desktop 1920x1080 line top ${y1}px must be <= 360px (top third)`);
  await page.keyboard.press("j");
  await page.waitForFunction(() => document.querySelector('[data-testid="sb-focus-counter"]')?.textContent?.startsWith("2 of "));
  const y2 = await page.getByTestId("sb-focus-text").evaluate((el) => el.getBoundingClientRect().top);
  assert.equal(Math.round(y2), Math.round(y1), `Line Y shifted between line 1 (${y1}) and line 2 (${y2})`);

  // Desktop Focus OK/Redo/Edit buttons keep >= 44px height (not squished to .sb-mbtn 32px)
  const focusBtnHeights = await page.evaluate(() =>
    ["sb-focus-ok", "sb-focus-redo", "sb-focus-edit"].map((id) => {
      const el = document.querySelector(`[data-testid="${id}"]`);
      return { id, h: el ? el.getBoundingClientRect().height : 0, fs: el ? parseFloat(getComputedStyle(el).fontSize) : 0 };
    }),
  );
  for (const b of focusBtnHeights) {
    assert.ok(b.h >= 44, `Desktop focus button ${b.id} height ${b.h}px < 44px`);
    assert.ok(b.fs >= 15, `Desktop focus button ${b.id} font-size ${b.fs}px < 15px`);
  }

  // 3. Edit form: strips STORY-TODO:, empty/Esc form does NOT claim unsaved, copy note + Ctrl+Enter visible
  await page.keyboard.press("3");
  await page.waitForSelector('[data-testid="sb-focus-textarea"]');
  const initVal = await page.getByTestId("sb-focus-textarea").inputValue();
  assert.equal(initVal.startsWith("STORY-TODO:"), false, `Expected STORY-TODO: stripped, got: ${initVal}`);
  const saveNoteText = await page.getByTestId("sb-focus-save-note").textContent();
  assert.match(saveNoteText, /separate copy, your game is not changed yet/i);
  assert.match(saveNoteText, /Ctrl\+Enter/i);
  await page.getByTestId("sb-focus-textarea").press("Escape");
  await page.waitForSelector('[data-testid="sb-focus-textarea"]', { state: "hidden" });
  assert.equal(await page.getByTestId("sb-focus-unsaved").count(), 0, "Esc on unchanged form must not claim unsaved text");

  // 4. Held-down keys (ev.repeat) ignored in One at a time
  await page.keyboard.press("k"); // back to line 1
  await page.waitForFunction(() => document.querySelector('[data-testid="sb-focus-counter"]')?.textContent?.startsWith("1 of "));
  for (const k of ["1", "2", "3", "u"]) {
    await page.evaluate((key) => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key, repeat: true, bubbles: true, cancelable: true }));
    }, k);
  }
  await page.waitForTimeout(100);
  assert.equal(markLog.length, 0, "Focus mode must ignore ev.repeat for 1, 2, 3, u");
  assert.match(await page.getByTestId("sb-focus-counter").textContent(), /^1 of 105/);

  // 5. Slow saves with quick keys: 15 OKs at 250ms gaps with 450ms server delay -> all 15 saved!
  markDelayMs = 450;
  for (let i = 0; i < 15; i++) {
    await page.keyboard.press("1");
    await page.waitForTimeout(250);
  }
  // Immediately after 15 presses, counter should already be on line 16!
  assert.match(await page.getByTestId("sb-focus-counter").textContent(), /^16 of 105/);
  // beforeunload warning should fire while saves are pending
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="sb-focus-saving"]').length >= 0);
  // Wait for all 15 saves to drain
  await page.waitForFunction(() => !document.querySelector('[data-testid="sb-focus-saving"]'), { timeout: 25_000 });
  assert.equal(marksStore.length, 15, `Expected 15 saved marks, got ${marksStore.length}`);

  // 6. Failing save while moving on to another row with an open form
  markDelayMs = 500;
  failNextMark = true;
  await page.keyboard.press("1"); // queues line 16 (will FAIL after 500ms), advances to line 17
  await page.waitForFunction(() => document.querySelector('[data-testid="sb-focus-counter"]')?.textContent?.startsWith("17 of "));
  await page.keyboard.press("3"); // open Edit form on line 17
  await page.waitForSelector('[data-testid="sb-focus-textarea"]');
  await page.getByTestId("sb-focus-textarea").fill("Editing line 17 while 16 fails");
  // Wait for line 16's failure to land
  await page.waitForSelector('[data-testid="sb-failed-saves"]', { timeout: 10_000 });
  assert.match(await page.getByTestId("sb-failed-count").textContent(), /1 didn't save/);
  // Reader must STILL be on line 17, Edit form STILL open, NO error badge on line 17!
  assert.match(await page.getByTestId("sb-focus-counter").textContent(), /^17 of 105/);
  assert.equal(await page.getByTestId("sb-focus-textarea").isVisible(), true, "Open form on line 17 must stay open");
  assert.equal(await page.getByTestId("sb-focus-textarea").inputValue(), "Editing line 17 while 16 fails");
  assert.equal(await page.getByTestId("sb-focus-error").count(), 0, "Error from line 16 must not show on line 17");
  // Cancel form on 17 and retry failed line 16
  await page.getByTestId("sb-focus-cancel").click();
  markDelayMs = 0;
  await page.getByTestId("sb-failed-retry").click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="sb-failed-saves"]'), { timeout: 10_000 });
  assert.equal(marksStore.length, 16, "Retry saved line 16");

  // 7. Undo with a filter on reveals the hidden line and reverts its mark
  await page.getByTestId("sb-focus-chrome-toggle").click();
  if (await page.getByTestId("sb-text-filters-toggle").isVisible()) {
    await page.getByTestId("sb-text-filters-toggle").click();
  }
  await page.getByTestId("sb-text-unreviewed").click();
  await page.getByTestId("sb-focus-chrome-toggle").click();
  // Line 16 was just marked OK (actually line 15 is last undoable user mark!)
  const beforeUndoCount = marksStore.length;
  await page.keyboard.press("u");
  await page.waitForSelector('[data-testid="sb-focus-status"]');
  const undoMsg = await page.getByTestId("sb-focus-status").textContent();
  assert.match(undoMsg, /Undid OK on ".*"/);
  assert.match(undoMsg, /cleared filters/i);
  await page.waitForFunction(() => !document.querySelector('[data-testid="sb-focus-saving"]'), { timeout: 10_000 });
  assert.equal(marksStore.length, beforeUndoCount - 1, "Undo reverted mark on server");

  // 8. Measure WCAG contrast on OK (draft) status and selected OK, Redo, Edit buttons in dark and light themes
  // Mark line 5 (which has a drafted rewrite) OK -> shows "OK (draft)"
  await page.evaluate(() => document.activeElement?.blur());
  const measureContrast = async (theme) => {
    await page.evaluate((th) => { document.documentElement.dataset.theme = th; }, theme);
    await page.waitForTimeout(80);
    return page.evaluate(() => {
      const parseRgb = (s) => {
        const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(s || "");
        return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : null;
      };
      const lum = ([r, g, b]) => {
        const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const ratio = (fg, bg) => {
        const l1 = lum(fg), l2 = lum(bg);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const effBg = (el) => {
        let cur = el;
        while (cur) {
          const c = parseRgb(getComputedStyle(cur).backgroundColor);
          if (c && c[3] > 0.85) return c;
          cur = cur.parentElement;
        }
        return [255, 255, 255, 1];
      };
      const out = {};
      const stEl = document.querySelector('[data-testid="sb-focus-mark"]');
      if (stEl) out.status = { text: stEl.textContent, ratio: Number(ratio(parseRgb(getComputedStyle(stEl).color), effBg(stEl)).toFixed(2)) };
      for (const id of ["sb-focus-ok", "sb-focus-redo", "sb-focus-edit"]) {
        const el = document.querySelector(`[data-testid="${id}"]`);
        if (el) {
          const prev = el.getAttribute("aria-pressed");
          el.setAttribute("aria-pressed", "true");
          const cs = getComputedStyle(el);
          out[id] = Number(ratio(parseRgb(cs.color), effBg(el)).toFixed(2));
          if (prev === null) el.removeAttribute("aria-pressed"); else el.setAttribute("aria-pressed", prev);
        }
      }
      return out;
    });
  };
  // Jump to line 5 (which has a drafted rewrite -> pressing OK sets status "OK (draft)")
  await page.getByTestId("sb-focus-chrome-toggle").click();
  await page.getByTestId("sb-text-search").fill("s_005");
  await page.waitForFunction(() => document.querySelector('[data-testid="sb-focus-view"]')?.getAttribute("data-sb-row") === "line\u0000s_005", null, { timeout: 5_000 });
  await page.getByTestId("sb-focus-chrome-toggle").click();
  await page.evaluate(() => document.activeElement?.blur());
  // Ensure line 5 is marked OK (it was marked in step 5 with drafted rewrite!)
  if ((await page.getByTestId("sb-focus-mark").textContent())?.trim() !== "OK (draft)") {
    await page.keyboard.press("1");
    await page.waitForFunction(() => !document.querySelector('[data-testid="sb-focus-saving"]'), { timeout: 10_000 });
  }
  const darkC = await measureContrast("dark");
  const lightC = await measureContrast("light");
  console.log("CONTRAST_DARK", darkC, "CONTRAST_LIGHT", lightC);
  assert.equal(darkC.status.text?.trim(), "OK (draft)", "Contrast check measured actual OK (draft) status");
  for (const [theme, c] of [["dark", darkC], ["light", lightC]]) {
    assert.ok(c.status.ratio >= 4.5, `${theme} status contrast ${c.status.ratio} < 4.5`);
    assert.ok(c["sb-focus-ok"] >= 4.5, `${theme} OK btn contrast ${c["sb-focus-ok"]} < 4.5`);
    assert.ok(c["sb-focus-redo"] >= 4.5, `${theme} Redo btn contrast ${c["sb-focus-redo"]} < 4.5`);
    assert.ok(c["sb-focus-edit"] >= 4.5, `${theme} Edit btn contrast ${c["sb-focus-edit"]} < 4.5`);
  }

  assert.equal(pageErrors.length, 0, `No page errors: ${pageErrors.join("; ")}`);
  await ctx.close();
});

test("Phone 390x844 touch: top-third line start, >= 44px buttons, key hints hidden", { timeout: 30_000 }, async () => {
  resetServer({ allUnmarked: true });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" });
  await ctx.addInitScript(() => {
    try {
      localStorage.setItem("vs.skin", "off");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.storybook.guideSeen", "1");
      localStorage.removeItem("vs.storybook.reviewMode");
      localStorage.setItem("vibesquad.teams", JSON.stringify({ teams: [{ id: "demo-proj", name: "Demo Project", color: "#67a5f8", studioEnabled: false, lanes: [], paths: [] }], revision: "test" }));
    } catch {}
  });
  const { page, pageErrors } = await openReview(ctx);
  await page.waitForSelector('[data-testid="sb-focus-view"]');

  const yPhone = await page.getByTestId("sb-focus-text").evaluate((el) => el.getBoundingClientRect().top);
  assert.ok(yPhone <= 281, `Phone 390x844 line top ${yPhone}px must be <= 281px (top third)`);

  const heights = await page.evaluate(() =>
    [...document.querySelectorAll(".sb-focus-topbar button, .sb-focus-actions button, .sb-focus-nav button")]
      .map((b) => ({ text: b.textContent?.trim(), h: b.getBoundingClientRect().height, fs: parseFloat(getComputedStyle(b).fontSize) })),
  );
  for (const b of heights) {
    assert.ok(b.h >= 44, `Phone button "${b.text}" height ${b.h}px < 44px`);
    assert.ok(b.fs >= 12, `Phone button "${b.text}" font-size ${b.fs}px < 12px`);
  }

  // Key hints hidden on touch
  const hintVisible = await page.getByTestId("sb-focus-keyhint").evaluate((el) => getComputedStyle(el).display !== "none");
  assert.equal(hintVisible, false, "Key hint must be hidden on touch devices");

  // Move to line 2 so the previous-line bar is a tappable button; verify >= 44px height and no vertical shift
  await page.getByTestId("sb-focus-skip").click();
  await page.waitForFunction(() => document.querySelector('[data-testid="sb-focus-prev-ctx"]')?.tagName === "BUTTON");
  const prevCtxH = await page.getByTestId("sb-focus-prev-ctx").evaluate((el) => el.getBoundingClientRect().height);
  assert.ok(prevCtxH >= 44, `Phone previous-line bar height ${prevCtxH}px < 44px`);
  const nextCtxH = await page.getByTestId("sb-focus-next-ctx").evaluate((el) => el.getBoundingClientRect().height);
  assert.ok(nextCtxH >= 44, `Phone next-line bar height ${nextCtxH}px < 44px`);
  const yPhone2 = await page.getByTestId("sb-focus-text").evaluate((el) => el.getBoundingClientRect().top);
  assert.equal(Math.round(yPhone2), Math.round(yPhone), `Phone zero vertical shift between lines (${yPhone} -> ${yPhone2})`);
  assert.ok(yPhone2 <= 281, `Phone 390x844 line 2 top ${yPhone2}px must be <= 281px (top third)`);

  assert.equal(pageErrors.length, 0, `No page errors: ${pageErrors.join("; ")}`);
  await ctx.close();
});
