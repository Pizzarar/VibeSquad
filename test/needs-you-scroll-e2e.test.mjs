// Home Shell H4: the Decide page scrolls as one surface.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession, withStepTimeout } from "../scripts/ui-overlap/env.mjs";

const chromium = resolvePlaywright({ npx: false })?.chromium ?? null;
const exe = findBrowser();
const skip = browserSkipReason({ pw: chromium, exe });
const STEP_MS = 30_000;
const TEST_MS = 300_000;
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png" };

async function serveStaticDist() {
  const dist = path.join(REPO_ROOT, "dist");
  const server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    const fp = path.join(dist, pathname === "/" ? "index.html" : pathname);
    if (!existsSync(fp) || statSync(fp).isDirectory()) { res.statusCode = 404; res.end("nf"); return; }
    res.setHeader("content-type", MIME[path.extname(fp).toLowerCase()] ?? "application/octet-stream");
    createReadStream(fp).on("error", () => { res.statusCode = 404; res.end(); }).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

for (const theme of ["dark", "light"]) for (const [w, h] of [[1440, 720], [1920, 900]]) {
  test(`the Decide page scrolls past the full Needs-you list (${theme} ${w}x${h})`, { skip }, async (t) => {
    await withBrowserSession(
      {
        signal: t.signal, workTimeoutMs: TEST_MS,
        chromium,
        exe,
        serve: serveStaticDist,
        stepTimeoutMs: STEP_MS,
      },
      async ({ baseUrl, step, openPage }) => {
        const label = `needs-you-${theme}-${w}x${h}`;
        const { context, page } = await openPage({
          label,
          contextOptions: { viewport: { width: w, height: h }, colorScheme: theme },
          initScript: `try{ localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); const p=JSON.parse(localStorage.getItem("vs.prefs.v1")||"{}"); localStorage.setItem("vs.prefs.v1", JSON.stringify({...p,"app.theme":"${theme}"})); }catch{}`,
          routes: false,
          url: `${baseUrl}/?demo=1&riff=1&crowd=1&view=decisions`,
          defaultTimeout: STEP_MS,
        });
        try {
          await step(`${label}: verify the full Decide ask list scrolls as one surface without nested scrolling`, async () => {
            await page.waitForSelector('[data-testid="boring-decision-feed"] article.boring-decision-card', { timeout: 20000 });
            const m = await page.evaluate(() => {
              const feed = document.querySelector('[data-testid="boring-decision-feed"]');
              const lists = [...feed.querySelectorAll(".boring-decision-cards")];
              const cards = [...feed.querySelectorAll("article.boring-decision-card")];
              const listMetrics = lists.map((el) => ({
                sh: el.scrollHeight,
                ch: el.clientHeight,
                sw: el.scrollWidth,
                cw: el.clientWidth,
                overflow: getComputedStyle(el).overflowY,
              }));
              const scroller = feed.closest(".boring-decision-wrap") ?? document.scrollingElement;
              return {
                feedOverflow: getComputedStyle(feed).overflowY,
                feedSh: feed.scrollHeight,
                feedCh: feed.clientHeight,
                feedSw: feed.scrollWidth,
                feedCw: feed.clientWidth,
                n: cards.length,
                listMetrics,
                pageScrollable: scroller.scrollHeight > scroller.clientHeight,
                scrollerSh: scroller.scrollHeight,
                scrollerCh: scroller.clientHeight,
              };
            });
            console.log(`${theme} ${w}x${h}`, JSON.stringify(m));
            assert.equal(m.feedOverflow, "visible", "feed itself must not trap vertical scrolling");
            assert.ok(m.feedSh <= m.feedCh + 1, "all cards fit vertically in the feed without nested clipping");
            assert.ok(m.feedSw <= m.feedCw + 1, "no horizontal clip/scroll in the feed");
            for (const lm of m.listMetrics) {
              assert.equal(lm.overflow, "visible", "card group must not trap vertical scrolling");
              assert.ok(lm.sh <= lm.ch + 1, "all cards fit vertically in each group");
              assert.ok(lm.sw <= lm.cw + 1, "no horizontal clip/scroll in each group");
            }
            assert.ok(m.n >= 10, `expected populated Decide queue, got ${m.n}`);
            assert.equal(m.pageScrollable, true, "long Decide queue requires scrolling the page surface");
            const count = page.getByTestId("one-decide-count");
            await count.scrollIntoViewIfNeeded();
            const bounds = await count.boundingBox();
            assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= h, "Decide count header is reachable by page scrolling");
          });

          await step(`${label}: verify the last ask card and focused control stay visible and unoccluded`, async () => {
            const lastCard = page.locator('[data-testid="boring-decision-feed"] article.boring-decision-card').last();
            const control = lastCard.locator("button:not(:disabled)").first();
            await lastCard.scrollIntoViewIfNeeded();
            await control.focus();
            const r = await page.evaluate(() => {
              const cards = [...document.querySelectorAll('[data-testid="boring-decision-feed"] article.boring-decision-card')];
              const card = cards.at(-1);
              const btn = document.activeElement;
              const cr = card.getBoundingClientRect();
              const br = btn.getBoundingClientRect();
              const bar = document.querySelector('[data-testid="boring-decision-bar"]');
              const barTop = bar ? bar.getBoundingClientRect().top : window.innerHeight;
              const cx = br.left + br.width / 2;
              const cy = br.top + br.height / 2;
              const hit = document.elementFromPoint(cx, cy);
              return {
                vh: window.innerHeight,
                vw: window.innerWidth,
                card: [cr.top, cr.bottom, cr.left, cr.right],
                btn: [br.top, br.bottom, br.left, br.right],
                barTop,
                insideCard: card.contains(btn),
                hitOk: !!hit && (btn === hit || btn.contains(hit)),
              };
            });
            console.log("lastCard", JSON.stringify(r));
            assert.equal(r.insideCard, true, "focused control belongs to the last ask card");
            assert.ok(r.btn[0] >= 0 && r.btn[1] <= r.vh && r.btn[1] <= r.barTop + 1, "focused control stays in view above any sticky bar");
            assert.ok(r.btn[2] >= 0 && r.btn[3] <= r.vw, "focused control stays horizontally in view");
            assert.ok(r.btn[0] >= r.card[0] - 0.5 && r.btn[1] <= r.card[1] + 0.5 && r.btn[2] >= r.card[2] - 0.5, "focused control stays inside its card");
            assert.equal(r.hitOk, true, "focused control is not covered by a sticky bar or overlay");
          });
        } finally {
          await withStepTimeout("context.close", () => context.close(), 5_000).catch(() => {});
        }
      },
    );
  });
}
