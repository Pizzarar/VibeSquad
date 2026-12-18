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
          const patch = (p) => page.evaluate((p) => window.__vsDemoPatchAgent("demo-aud", p), p);
          const perm = (command) => ({ pendingPermissions: [{ id: "p1", name: "Bash", title: "Bash", input: { command } }] });
          const row = page.locator(".boring-needs-rows .boring-needs-item", { has: page.getByTestId("boring-needs-open-demo-aud") });
          const toggle = row.getByTestId("boring-needs-reason-toggle");
          const bounds = (sel) => row.evaluate((li, sel) => [...li.querySelectorAll(sel)].map((b) => { const r = b.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }), sel);
          const controls = async () => ({ allow: await bounds("[data-testid=boring-needs-allow]"), deny: await bounds("[data-testid=boring-needs-deny]"), open: await bounds(".boring-needs-open") });
          // Reason changes go through the real store -> React render path (not a DOM edit).
          await patch(perm(LONG));
          await toggle.waitFor({ timeout: 5000 });
          assert.equal(await toggle.getAttribute("aria-expanded"), "false");
          assert.equal((await controls()).allow.length, 1, "clipped permission row has Allow");
          const pre = await controls();
          const preH = await row.evaluate((li) => li.getBoundingClientRect().height);
          const cs = await toggle.evaluate((b) => ({ op: getComputedStyle(b).opacity, color: getComputedStyle(b).color }));
          assert.equal(cs.op, "1", "dim by colour, not opacity");
          if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await row.screenshot({ path: path.join(SHOTS, `${label}-collapsed.png`) }); }
          await toggle.focus();
          await page.keyboard.press("Enter");
          assert.equal(await toggle.getAttribute("aria-expanded"), "true");
          assert.ok(await toggle.evaluate((b) => b === document.activeElement), "focus stays on the toggle");
          const post = await row.evaluate((li) => { const r = li.querySelector(".boring-needs-reason"); return { h: li.getBoundingClientRect().height, clipped: r.scrollHeight - r.clientHeight > 1 }; });
          assert.equal(post.clipped, false, "full text visible when expanded");
          assert.ok(post.h > preH, "row grows when expanded");
          assert.deepEqual(await controls(), pre, "Allow, Deny and Open keep their full bounds when the reason expands");
          if (SHOTS) await row.screenshot({ path: path.join(SHOTS, `${label}-expanded.png`) });
          // Keyboard order: decision buttons come before the growing reason + toggle.
          assert.ok(await row.evaluate((li) => { const k = (id) => li.querySelector(`[data-testid=${id}]`); return !!(k("boring-needs-allow").compareDocumentPosition(k("boring-needs-reason-toggle")) & Node.DOCUMENT_POSITION_FOLLOWING); }), "Allow precedes the toggle");
          await page.keyboard.press("Space");
          assert.equal(await toggle.getAttribute("aria-expanded"), "false");
          assert.deepEqual(await controls(), pre, "bounds identical after collapse");
          assert.equal(await row.evaluate((li) => li.getBoundingClientRect().height), preH, "collapses to the original height");
          // R3: expanded + toggle focused, then a shorter reason arrives for the same row: collapsed, toggle gone, focus on Open.
          await page.keyboard.press("Enter");
          assert.equal(await toggle.getAttribute("aria-expanded"), "true");
          await patch(perm("ls"));
          await toggle.waitFor({ state: "detached", timeout: 5000 });
          assert.equal(await row.locator(".boring-needs-reason.expanded").count(), 0, "new reason starts collapsed");
          assert.ok(await row.evaluate((li) => document.activeElement === li.querySelector(".boring-needs-open")), "focus moves to the row's Open button, not body");
          // R1: text reflows (a web font landing) without resizing the clamped box: remeasure on fonts loadingdone.
          await patch(perm("ls -la /tmp/save_dir/slots"));
          assert.equal(await toggle.count(), 0, "fitting reason has no toggle");
          const box0 = await row.locator(".boring-needs-reason").evaluate((e) => [e.clientWidth, e.clientHeight]);
          await row.locator(".boring-needs-reason").evaluate((e) => { e.style.height = `${e.clientHeight}px`; e.style.letterSpacing = "60px"; });
                    await page.evaluate(() => document.fonts.dispatchEvent(new Event("loadingdone")));
          await toggle.waitFor({ timeout: 5000 });
          assert.deepEqual(await row.locator(".boring-needs-reason").evaluate((e) => [e.clientWidth, e.clientHeight]), box0, "clamped box did not change size");
          await row.locator(".boring-needs-reason").evaluate((e) => { e.style.letterSpacing = ""; e.style.height = ""; });
          // A reason that fits: no toggle on the other rows.
          const items = page.locator(".boring-needs-rows .boring-needs-item");
          const n = await items.count();
          let short = 0;
          for (let i = 0; i < n; i++) {
            const m = await items.nth(i).evaluate((li) => { const r = li.querySelector(".boring-needs-reason"); return r && !li.querySelector("[data-testid=boring-needs-open-demo-aud]") ? { fits: r.scrollHeight - r.clientHeight <= 1, tog: !!li.querySelector(".boring-needs-reason-toggle") } : null; });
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
