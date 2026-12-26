// @desk U3 (moved to One Decide, idea-3140): row location + name layout geometry on Decide cards and Waiting in chat rows,
// probed in a real browser (?demo) at narrow column widths 290/307, light + dark.
// Note: BoringInbox's boring-needs-you-item is no longer rendered on One Decide (?demo=&view=decisions); it only renders in
// the Classic sidebar (src/App.tsx:433) with sidebarMenu=true. This test covers the same user need on One Decide.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, statSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT, ensureDist, withStepTimeout, closeBrowser, closeServer, LOCK_WAIT_MS, VITE_BUILD_MS, DEFAULT_LAUNCH_TIMEOUT_MS, findBrowser, resolvePlaywright, browserSkipReason } from "../scripts/ui-overlap/env.mjs";

let pw, exe, server, baseUrl, browser, unavailable;
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const WRITE_SHOTS = process.env.DESK_U3_SHOTS === "1";
const SHOTS = WRITE_SHOTS ? path.join(REPO_ROOT, "artifacts", "desk-u3") : path.join(os.tmpdir(), "desk-u3-unused");

const WIDTH_CASES = [
  { label: 290, viewport: { width: 1280, height: 900 }, expectedW: 290 },
  { label: 307, viewport: { width: 1920, height: 1080 }, expectedW: 307.2 },
];

let launched, tearingDown = false;
const T = { timeout: 120_000 };
const newCtx = async (opts) => { const c = await withStepTimeout("browser.newContext", () => browser.newContext(opts), 15_000); c.setDefaultTimeout(30_000); c.setDefaultNavigationTimeout(30_000); return c; };
const newPg = (c) => withStepTimeout("context.newPage", () => c.newPage(), 15_000);
const closeCtx = (c) => withStepTimeout("context.close", () => c.close(), 5_000).catch(() => {});

before(async () => {
  pw = resolvePlaywright({ npx: false });
  exe = findBrowser();
  const why = browserSkipReason({ pw, exe });
  if (why) { unavailable = why; return; }
  await withStepTimeout("ensureDist", () => ensureDist(), LOCK_WAIT_MS + VITE_BUILD_MS + 5_000);
  const dist = path.join(REPO_ROOT, "dist");
  server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    const fp = path.join(dist, pathname === "/" ? "index.html" : pathname);
    if (!existsSync(fp) || statSync(fp).isDirectory()) { res.statusCode = 404; res.end("nf"); return; }
    res.setHeader("content-type", MIME[path.extname(fp).toLowerCase()] ?? "application/octet-stream");
    createReadStream(fp).on("error", () => { res.statusCode = 404; res.end(); }).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const launching = pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"], timeout: DEFAULT_LAUNCH_TIMEOUT_MS });
  launching.then((b) => { launched = b; if (tearingDown) void closeBrowser(b, { force: true }); }, () => {});
  browser = await withStepTimeout("chromium.launch", launching, DEFAULT_LAUNCH_TIMEOUT_MS + 5_000);
  if (WRITE_SHOTS) mkdirSync(SHOTS, { recursive: true });
});
after(async () => {
  tearingDown = true;
  await closeBrowser(browser ?? launched, { force: !browser });
  await closeServer(server);
});

const measuredWidths = new Map();

for (const theme of ["light", "dark"]) {
  for (const { label: width, viewport, expectedW } of WIDTH_CASES) {
    test(`U3: One Decide rows at ${width}px (${theme}): long project/lane names readable, no overflow, Waiting in chat + Decide card bounds`, T, async (t) => {
      if (unavailable) return t.skip(unavailable);
      const context = await newCtx({ viewport, colorScheme: theme });
      try {
        await context.addInitScript(`try{ localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); const p=JSON.parse(localStorage.getItem("vs.prefs.v1")||"{}"); localStorage.setItem("vs.prefs.v1", JSON.stringify({...p,"app.theme":"${theme}"})); }catch{}`);
        const page = await newPg(context);
        await page.goto(`${baseUrl}/?demo=1&riff=1&crowd=1&view=decisions`, { waitUntil: "domcontentloaded" });
        await page.waitForSelector('[data-testid="boring-decision-desk"]', { timeout: 20000 });
        await page.waitForSelector('.boring-decision-feed .boring-decision-card', { timeout: 20000 });
        // Ensure a real Waiting in chat row is rendered via the store -> React path.
        await page.evaluate(() => window.__vsDemoPatchAgent("demo-aud", {
          pendingPermissions: [{ id: "p1", name: "Bash", title: "Bash", input: { command: "ls -la /projects/demo" } }],
        }));
        await page.waitForSelector('[data-testid="decide-waiting-in-chat-demo-aud"]', { timeout: 10000 });
        await page.addStyleTag({ content: `html[data-vibe="boring"] [data-testid="boring-decision-desk"] { box-sizing: border-box; width: ${expectedW}px; max-width: ${expectedW}px; }` });

        const deskW = await page.evaluate(() => document.querySelector('[data-testid="boring-decision-desk"]')?.getBoundingClientRect().width ?? 0);
        assert.ok(Math.abs(deskW - expectedW) <= 1.5, `Decide width at ${viewport.width}px should be ~${expectedW}px, got ${deskW}px`);
        measuredWidths.set(`${theme}:${width}`, deskW);

        if (WRITE_SHOTS) await page.locator('[data-testid="boring-decision-desk"]').screenshot({ path: path.join(SHOTS, `decide-loc-${width}-${theme}.png`) });

        // 1. Stock Decide cards: meta chip, ask and decides stay inside the card with no hidden clipping.
        const cards = await page.evaluate(() => [...document.querySelectorAll('.boring-decision-feed .boring-decision-card')].slice(0, 4).map((card) => {
          const cr = card.getBoundingClientRect();
          const meta = card.querySelector('.boring-decision-card-meta');
          const chip = card.querySelector('[data-testid="context-chip"]');
          const ask = card.querySelector('.boring-decision-ask');
          const decides = card.querySelector('.boring-decision-decides');
          const info = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight, textOverflow: cs.textOverflow };
          };
          return { id: card.dataset.askId || card.dataset.testid, cardR: cr.right, cardL: cr.left, meta: info(meta), chip: info(chip), ask: info(ask), decides: info(decides) };
        }));
        assert.ok(cards.length >= 1, `demo has >= 1 Decide card (got ${cards.length})`);
        for (const c of cards) {
          assert.ok(c.meta && c.meta.r <= c.cardR + 1, `card meta inside bounds: ${c.id} (${c.meta?.r} vs ${c.cardR})`);
          if (c.chip) {
            assert.ok(c.chip.w > 0, `card location chip visible: ${c.id}`);
            assert.ok(c.chip.r <= c.cardR + 1, `card location chip inside card: ${c.id}`);
            assert.ok(c.chip.sw <= c.chip.cw + 1, `card location chip not clipped horizontally: ${c.id} (${c.chip.sw} vs ${c.chip.cw})`);
            assert.notEqual(c.chip.textOverflow, "ellipsis", `card location chip not ellipsized: ${c.id}`);
          }
          if (c.ask) {
            assert.ok(c.ask.r <= c.cardR + 1, `card ask inside card: ${c.id}`);
            assert.ok(c.ask.sw <= c.ask.cw + 1, `card ask not overflowing: ${c.id}`);
          }
          if (c.decides) {
            assert.ok(c.decides.r <= c.cardR + 1, `card decides inside card: ${c.id}`);
          }
        }

        // 2. Stock Waiting in chat row geometry + injected stress cases for long project/lane names.
        const cases = [
          { name: "stock", mutate: false },
          { name: "medium-lane-long-proj", mutate: true, proj: "Windows · Demo App Overworld Remaster", lane: "Standing Teams" },
          { name: "short-lane-long-proj", mutate: true, proj: "Escape From Idle Definitive Edition Collection", lane: "UI" },
          { name: "long-lane-27plus", mutate: true, proj: "Main Game Project", lane: "Main Game Overworld Quests And Dialogue" },
          { name: "empty-lane", mutate: true, proj: "Demo Project", lane: "" },
        ];
        for (const c of cases) {
          const m = await page.evaluate((tc) => {
            const row = document.querySelector('[data-testid="decide-waiting-in-chat-demo-aud"]');
            const main = row.querySelector('.boring-decision-offscreen-main');
            const actions = row.querySelector('.boring-decision-offscreen-actions');
            const btn = actions.querySelector('button');
            const squad = row.querySelector('.boring-decision-offscreen-squad');
            const lane = row.querySelector('.boring-decision-lane-pill');
            const meta = row.querySelector('.boring-decision-card-meta');
            if (tc.mutate) {
              squad.textContent = tc.proj;
              lane.textContent = tc.lane;
              lane.style.display = tc.lane ? "" : "none";
            }
            const rr = row.getBoundingClientRect();
            const mr = main.getBoundingClientRect();
            const ar = actions.getBoundingClientRect();
            const br = btn.getBoundingClientRect();
            const sr = squad.getBoundingClientRect();
            const lr = lane.getBoundingClientRect();
            const mtr = meta.getBoundingClientRect();
            const sqCs = getComputedStyle(squad);
            const lnCs = getComputedStyle(lane);
            return {
              rowL: rr.left, rowR: rr.right, rowSW: row.scrollWidth, rowCW: row.clientWidth,
              mainR: mr.right, mainSW: main.scrollWidth, mainCW: main.clientWidth,
              actL: ar.left, actR: ar.right, btnR: br.right,
              metaR: mtr.right,
              squadW: sr.width, squadR: sr.right, squadSW: squad.scrollWidth, squadCW: squad.clientWidth, squadOverflow: sqCs.textOverflow,
              laneText: lane.textContent, laneW: lr.width, laneR: lr.right, laneSW: lane.scrollWidth, laneCW: lane.clientWidth, laneOverflow: lnCs.textOverflow,
            };
          }, c);
          assert.ok(m.squadW > 0, `${c.name}: project stays visible (${m.squadW}px)`);
          assert.ok(m.squadR <= m.rowR + 1, `${c.name}: project inside row (${m.squadR} vs ${m.rowR})`);
          assert.ok(m.squadSW <= m.squadCW + 1, `${c.name}: project not clipped horizontally (${m.squadSW} vs ${m.squadCW})`);
          assert.notEqual(m.squadOverflow, "ellipsis", `${c.name}: project not ellipsized`);
          if (m.laneText.trim()) {
            assert.ok(m.laneW > 0, `${c.name}: lane stays visible (${m.laneW}px)`);
            assert.ok(m.laneR <= m.rowR + 1, `${c.name}: lane inside row (${m.laneR} vs ${m.rowR})`);
            assert.ok(m.laneSW <= m.laneCW + 1, `${c.name}: lane not clipped horizontally (${m.laneSW} vs ${m.laneCW})`);
            assert.notEqual(m.laneOverflow, "ellipsis", `${c.name}: lane not ellipsized`);
          }
          assert.ok(m.btnR <= m.rowR + 1, `${c.name}: Open chat button stays inside row (${m.btnR} vs ${m.rowR})`);
          assert.ok(m.mainR <= m.actL + 1, `${c.name}: text column does not overlap Open chat (${m.mainR} vs ${m.actL})`);
          assert.ok(m.rowSW <= m.rowCW + 1, `${c.name}: row has no horizontal overflow (${m.rowSW} vs ${m.rowCW})`);
        }
      } finally { await closeCtx(context); }
    });
  }
}

test("U3: 290px and 307px runs actually exercised distinct widths", (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const theme of ["light", "dark"]) {
    const w290 = measuredWidths.get(`${theme}:290`);
    const w307 = measuredWidths.get(`${theme}:307`);
    assert.ok(w307 - w290 >= 15, `${theme}: 307px width (${w307}) must be wider than 290px width (${w290})`);
  }
});
