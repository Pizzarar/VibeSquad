// @bug idea-1206 A2: the sidebar Needs you list caps at ~4 cards and scrolls inside; Projects keeps its space.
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
  test(`needs-you list scrolls internally with 10 cards (${theme} ${w}x${h})`, { skip, timeout: TEST_MS }, async (t) => {
    await withBrowserSession(
      {
        signal: t.signal,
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
          initScript: `try{ localStorage.setItem("vs.vibePicked","1"); const p=JSON.parse(localStorage.getItem("vs.prefs.v1")||"{}"); localStorage.setItem("vs.prefs.v1", JSON.stringify({...p,"app.theme":"${theme}"})); }catch{}`,
          routes: false,
          url: `${baseUrl}/?demo=`,
          defaultTimeout: STEP_MS,
        });
        try {
          await step(`${label}: pad list to 10 cards and measure scroll box`, async () => {
            await page.waitForSelector(".boring-needs-rows .boring-needs-item", { timeout: 20000 });
            // Pad the real list to 10 cards by cloning its first card (layout test, not a data test).
            await page.evaluate(() => {
              const ul = document.querySelector(".boring-needs-rows");
              const first = ul.querySelector(".boring-needs-item");
              while (ul.querySelectorAll(".boring-needs-item").length < 10) ul.appendChild(first.cloneNode(true));
            });
            const m = await page.evaluate(() => {
              const ul = document.querySelector(".boring-needs-rows");
              const items = [...ul.querySelectorAll(".boring-needs-item")];
              const cardH = Math.max(...items.map((i) => i.getBoundingClientRect().height));
              const head = document.querySelector('[data-testid="boring-projects-head"]').getBoundingClientRect();
              const tree = document.querySelector('[data-testid="boring-project-tree"]');
              const tr = tree.getBoundingClientRect();
              const side = document.querySelector('[data-testid="boring-sidebar"]').getBoundingClientRect();
              return { sh: ul.scrollHeight, ch: ul.clientHeight, sw: ul.scrollWidth, cw: ul.clientWidth, cardH, n: items.length, headTop: head.top, headH: head.height, treeH: tr.height, sideBottom: side.bottom };
            });
            console.log(`${theme} ${w}x${h}`, JSON.stringify(m));
            assert.ok(m.sh > m.ch, "list scrolls internally");
            assert.ok(m.ch <= m.cardH * 4.5, `list height ${m.ch} holds near 4 cards (card ${m.cardH})`);
            assert.ok(m.ch < m.sh * 0.8, "well below 10 cards");
            assert.ok(m.sw <= m.cw + 1, "no horizontal clip/scroll");
            assert.ok(m.headTop < m.sideBottom - 20, "Projects header stays on-screen");
            assert.ok(m.treeH > 40 || m.headTop + m.headH < m.sideBottom, "Projects section not squished");
          });

          await step(`${label}: verify row menu on last visible card sits inside scroll box`, async () => {
            // The row menu on the last visible card must sit fully inside the scroll box (never clipped).
            const mb = await page.evaluate(() => {
              const ul = document.querySelector(".boring-needs-rows");
              const items = [...ul.querySelectorAll(".boring-needs-item")];
              const lr = ul.getBoundingClientRect();
              const last = items.find((i) => i.getBoundingClientRect().bottom > lr.bottom - 1) ?? items[items.length - 1];
              ul.scrollTop = ul.scrollHeight;
              return { ok: !!last };
            });
            assert.ok(mb.ok);
            const more = page.locator(".boring-needs-rows .boring-needs-item .boring-needs-more").last();
            await more.scrollIntoViewIfNeeded();
            await more.focus();
            const r = await page.evaluate(() => {
              const ul = document.querySelector(".boring-needs-rows");
              const lr = ul.getBoundingClientRect();
              const menu = [...ul.querySelectorAll(".boring-needs-menu")].pop();
              const mr = menu.getBoundingClientRect();
              return { list: [lr.top, lr.bottom, lr.left], menu: [mr.top, mr.bottom, mr.left, mr.width], shown: getComputedStyle(menu).display };
            });
            console.log("menu", JSON.stringify(r));
            assert.equal(r.shown, "flex");
            assert.ok(r.menu[0] >= r.list[0] - 0.5 && r.menu[1] <= r.list[1] + 0.5 && r.menu[2] >= r.list[2] - 0.5, "row menu fully inside the list");
          });
        } finally {
          await withStepTimeout("context.close", () => context.close(), 5_000).catch(() => {});
        }
      },
    );
  });
}
