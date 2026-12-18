// idea-2777: a clipped Needs-you reason expands in place; a short one shows no toggle and keeps its height.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, statSync, mkdirSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession, withStepTimeout } from "../scripts/ui-overlap/env.mjs";

const chromium = resolvePlaywright({ npx: false })?.chromium ?? null;
const exe = findBrowser();
const skip = browserSkipReason({ pw: chromium, exe });
const SHOTS = process.env.REASON_SHOTS_DIR;
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png" };
const LONG = "Approve saving the project in the new save format? This rewrites every slot file on disk, keeps one backup of the old format next to it, and cannot be undone once the old backup is pruned after seven days. ".repeat(3);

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

for (const theme of ["dark", "light"]) for (const [w, h, dpr] of [[3200, 1800, 1], [1920, 1080, 1], [1280, 720, 1]]) {
  test(`Needs-you reason expands in place (${theme} ${w}x${h})`, { skip, timeout: 300_000 }, async (t) => {
    await withBrowserSession({ signal: t.signal, chromium, exe, serve: serveStaticDist, stepTimeoutMs: 30_000 }, async ({ baseUrl, step, openPage }) => {
      const label = `reason-${theme}-${w}x${h}`;
      const { context, page } = await openPage({
        label,
        contextOptions: { viewport: { width: w, height: h }, deviceScaleFactor: dpr, colorScheme: theme },
        initScript: `try{ localStorage.setItem("vs.vibePicked","1"); const p=JSON.parse(localStorage.getItem("vs.prefs.v1")||"{}"); localStorage.setItem("vs.prefs.v1", JSON.stringify({...p,"app.theme":"${theme}"})); }catch{}`,
        routes: false,
        url: `${baseUrl}/?demo=1&riff=1&crowd=1&view=decisions`,
        defaultTimeout: 30_000,
      });
      try {
        await step(label, async () => {
          await page.waitForSelector(".boring-needs-rows .boring-needs-item", { timeout: 20000 });
          const items = page.locator(".boring-needs-rows .boring-needs-item");
          // Swap the first row's text to a long reason (same DOM node, React keeps it); the observer re-measures.
          await items.first().locator(".boring-needs-reason").evaluate((el, txt) => { el.textContent = txt; }, LONG);
          const first = items.first();
          const toggle = first.getByTestId("boring-needs-reason-toggle");
          await toggle.waitFor({ timeout: 5000 });
          const pre = await first.evaluate((li) => ({ h: li.getBoundingClientRect().height, btn: [...li.querySelectorAll(".boring-needs-open")].map((b) => b.getBoundingClientRect().top) }));
          assert.equal(await toggle.getAttribute("aria-expanded"), "false");
          const cs = await toggle.evaluate((b) => ({ op: getComputedStyle(b).opacity, color: getComputedStyle(b).color }));
          assert.equal(cs.op, "1", "dim by colour, not opacity");
          if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await first.screenshot({ path: path.join(SHOTS, `${label}-collapsed.png`) }); }
          await toggle.focus();
          await page.keyboard.press("Enter");
          assert.equal(await toggle.getAttribute("aria-expanded"), "true");
          assert.ok(await toggle.evaluate((b) => b === document.activeElement), "focus stays on the toggle");
          const post = await first.evaluate((li) => { const r = li.querySelector(".boring-needs-reason"); return { h: li.getBoundingClientRect().height, clipped: r.scrollHeight - r.clientHeight > 1, btn: [...li.querySelectorAll(".boring-needs-open")].map((b) => b.getBoundingClientRect().top) }; });
          assert.equal(post.clipped, false, "full text visible when expanded");
          assert.ok(post.h > pre.h, "row grows when expanded");
          assert.deepEqual(post.btn, pre.btn, "line-1 controls do not shift");
          if (SHOTS) await first.screenshot({ path: path.join(SHOTS, `${label}-expanded.png`) });
          await page.keyboard.press("Space");
          assert.equal(await toggle.getAttribute("aria-expanded"), "false");
          const back = await first.evaluate((li) => li.getBoundingClientRect().height);
          assert.equal(back, pre.h, "collapses to the original height");
          // A reason that fits: no toggle, height unchanged by this feature.
          const n = await items.count();
          let short = 0;
          for (let i = 1; i < n; i++) {
            const m = await items.nth(i).evaluate((li) => { const r = li.querySelector(".boring-needs-reason"); return r ? { fits: r.scrollHeight - r.clientHeight <= 1, tog: !!li.querySelector(".boring-needs-reason-toggle") } : null; });
            if (m?.fits) { short++; assert.equal(m.tog, false, "no toggle when the reason fits"); }
          }
          assert.ok(short > 0, "fixture has fitting rows");
        });
      } finally {
        await withStepTimeout("context.close", () => context.close(), 5_000).catch(() => {});
      }
    });
  });
}
