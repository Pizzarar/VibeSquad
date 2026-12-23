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
          initScript: `try{ localStorage.setItem("vs.vibePicked","1"); const p=JSON.parse(localStorage.getItem("vs.prefs.v1")||"{}"); localStorage.setItem("vs.prefs.v1", JSON.stringify({...p,"app.theme":"${theme}"})); }catch{}`,
          routes: false,
          url: `${baseUrl}/?demo=1&riff=1&crowd=1&view=decisions`,
          defaultTimeout: STEP_MS,
        });
        try {
          await step(`${label}: verify the full Needs-you list fits without nested scrolling`, async () => {
            await page.waitForSelector(".boring-needs-rows .boring-needs-item", { timeout: 20000 });
            const m = await page.evaluate(() => {
              const ul = document.querySelector(".boring-needs-rows");
              const items = [...ul.querySelectorAll(".boring-needs-item")];
              return { sh: ul.scrollHeight, ch: ul.clientHeight, sw: ul.scrollWidth, cw: ul.clientWidth, n: items.length, overflow: getComputedStyle(ul).overflowY };
            });
            console.log(`${theme} ${w}x${h}`, JSON.stringify(m));
            assert.equal(m.overflow, "visible");
            assert.ok(m.sh <= m.ch + 1, "all rows fit in the list");
            assert.ok(m.sw <= m.cw + 1, "no horizontal clip/scroll");
            assert.ok(m.n >= 10, "fixture uses actual queue rows");
            const summary = page.getByTestId("boring-decision-summary");
            await summary.scrollIntoViewIfNeeded();
            const bounds = await summary.boundingBox();
            assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= h, "decision summary is reachable by page scrolling");
          });

          await step(`${label}: verify the last row menu stays visible`, async () => {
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
