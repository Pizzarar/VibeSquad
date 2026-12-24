// idea-2777 (moved to One Decide, idea-3140): long reasons stay completely readable without clipping on One Decide.
// Note: BoringInbox's NeedsReason expand toggle (toggle={!sidebarMenu}) has no reachable render site now:
// App.tsx:433 passes sidebarMenu=true (toggle=false), BoringAde.tsx:1486 and ShellV2DirectionQueue.tsx:167 pass doneOnly,
// and ShellV2DirectionQueue.tsx:153 has zero callers. This test covers the same user need on Waiting in chat rows and Decide cards.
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
const LONG = "Approve saving the project in the new save format? This rewrites every slot file on disk, keeps one backup of the old format next to it, and cannot be undone once the old backup is pruned after seven days. ".repeat(3).trim();
const SHORT = "ls -la /projects/save_dir/slots";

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

for (const theme of ["dark", "light"]) for (const [w, h, dpr] of [[3200, 1800, 1.2], [1920, 1080, 1], [1280, 720, 1]]) {
  test(`One Decide long reason is readable without clipping (${theme} ${w}x${h})`, { skip }, async (t) => {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 300_000, chromium, exe, serve: serveStaticDist, stepTimeoutMs: 30_000 }, async ({ baseUrl, step, openPage }) => {
      const label = `reason-${theme}-${w}x${h}`;
      const { context, page } = await openPage({
        label,
        contextOptions: { viewport: { width: w, height: h }, deviceScaleFactor: dpr, colorScheme: theme },
        initScript: `try{ localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); const p=JSON.parse(localStorage.getItem("vs.prefs.v1")||"{}"); localStorage.setItem("vs.prefs.v1", JSON.stringify({...p,"app.theme":"${theme}"})); }catch{}`,
        routes: false,
        url: `${baseUrl}/?demo=1&riff=1&crowd=1&view=decisions`,
        defaultTimeout: 30_000,
      });
      try {
        await step(label, async () => {
          await page.waitForSelector('[data-testid="boring-decision-desk"]', { timeout: 20000 });
          const patch = (p) => page.evaluate((p) => window.__vsDemoPatchAgent("demo-aud", p), p);
          const perm = (command) => ({ pendingPermissions: [{ id: "p1", name: "Bash", title: "Bash", input: { command } }] });
          const row = page.getByTestId("decide-waiting-in-chat-demo-aud");
          const reason = row.locator(".boring-decision-decides");
          const openBtn = row.getByRole("button", { name: "Open chat", exact: true });

          // Short reason first (through the real store -> React render path).
          await patch(perm(SHORT));
          await row.waitFor({ timeout: 5000 });
          const shortH = await row.evaluate((el) => el.getBoundingClientRect().height);
          assert.ok((await reason.innerText()).includes(SHORT), "short reason shown");

          // Long reason arrives: full text readable with no line-clamp or ellipsis clipping; row grows; Open chat stays reachable.
          await patch(perm(LONG));
          await page.waitForFunction((needle) => {
            const r = document.querySelector('[data-testid="decide-waiting-in-chat-demo-aud"] .boring-decision-decides');
            return Boolean(r && r.textContent && r.textContent.includes(needle));
          }, LONG, { timeout: 5000 });
          const longMetrics = await row.evaluate((el) => {
            const r = el.querySelector(".boring-decision-decides");
            const main = el.querySelector(".boring-decision-offscreen-main");
            const btn = el.querySelector("button");
            const cs = getComputedStyle(r);
            const er = el.getBoundingClientRect();
            const mr = main.getBoundingClientRect();
            const br = btn.getBoundingClientRect();
            return {
              h: er.height,
              rowR: er.right,
              btnR: br.right,
              mainR: mr.right,
              btnL: br.left,
              clippedY: r.scrollHeight - r.clientHeight > 1,
              clippedX: r.scrollWidth - r.clientWidth > 1,
              clamp: cs.webkitLineClamp,
              textOverflow: cs.textOverflow,
              overflow: cs.overflow,
              textLen: r.textContent?.length ?? 0,
            };
          });
          assert.equal(longMetrics.clippedY, false, "full long reason visible vertically (no clamp clipping)");
          assert.equal(longMetrics.clippedX, false, "full long reason visible horizontally (no overflow clipping)");
          assert.notEqual(longMetrics.textOverflow, "ellipsis", "reason is not ellipsized");
          assert.ok(longMetrics.clamp === "none" || !longMetrics.clamp, `no line-clamp on reason (got ${longMetrics.clamp})`);
          assert.ok(longMetrics.h > shortH, `row grows for long reason (${longMetrics.h} vs ${shortH})`);
          assert.ok(longMetrics.btnR <= longMetrics.rowR + 1, "Open chat stays inside row");
          assert.ok(longMetrics.mainR <= longMetrics.btnL + 1, "reason text does not overlap Open chat");
          assert.ok(await openBtn.isVisible(), "Open chat remains visible");
          if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await row.screenshot({ path: path.join(SHOTS, `${label}-long.png`) }); }

          // When the short reason returns, the row shrinks back to its compact height.
          await patch(perm(SHORT));
          await page.waitForFunction((needle) => {
            const r = document.querySelector('[data-testid="decide-waiting-in-chat-demo-aud"] .boring-decision-decides');
            return Boolean(r && r.textContent && r.textContent.includes(needle) && r.textContent.length < 80);
          }, SHORT, { timeout: 5000 });
          assert.equal(await row.evaluate((el) => el.getBoundingClientRect().height), shortH, "row returns to compact height for short reason");

          // Narrow layout (290px): long reason still fully readable without clipping and Open chat stays inside row.
          await patch(perm(LONG));
          await page.waitForFunction((needle) => {
            const r = document.querySelector('[data-testid="decide-waiting-in-chat-demo-aud"] .boring-decision-decides');
            return Boolean(r && r.textContent && r.textContent.includes(needle));
          }, LONG, { timeout: 5000 });
          await page.evaluate(() => {
            const el = document.querySelector('[data-testid="decide-waiting-in-chat-demo-aud"]');
            el.style.boxSizing = "border-box";
            el.style.width = "290px";
          });
          const narrowMetrics = await row.evaluate((el) => {
            const r = el.querySelector(".boring-decision-decides");
            const btn = el.querySelector("button");
            const er = el.getBoundingClientRect();
            const br = btn.getBoundingClientRect();
            return {
              clippedY: r.scrollHeight - r.clientHeight > 1,
              clippedX: r.scrollWidth - r.clientWidth > 1,
              rowSW: el.scrollWidth,
              rowCW: el.clientWidth,
              btnR: br.right,
              rowR: er.right,
            };
          });
          assert.equal(narrowMetrics.clippedY, false, "narrow: full long reason visible vertically");
          assert.equal(narrowMetrics.clippedX, false, "narrow: full long reason visible horizontally");
          assert.ok(narrowMetrics.rowSW <= narrowMetrics.rowCW + 1, `narrow: row has no horizontal overflow (${narrowMetrics.rowSW} vs ${narrowMetrics.rowCW})`);
          assert.ok(narrowMetrics.btnR <= narrowMetrics.rowR + 1, "narrow: Open chat stays inside row");

          // Decide card long reason check (also readable without clipping).
          const cardCount = await page.locator(".boring-decision-feed .boring-decision-card .boring-decision-decides").count();
          assert.ok(cardCount > 0, "demo Decide feed has cards with decides reasons");
          const cardClipped = await page.evaluate((longText) => {
            const el = document.querySelector(".boring-decision-feed .boring-decision-card .boring-decision-decides");
            el.textContent = longText;
            return { y: el.scrollHeight - el.clientHeight > 1, x: el.scrollWidth - el.clientWidth > 1, ov: getComputedStyle(el).textOverflow };
          }, LONG);
          assert.equal(cardClipped.y, false, "Decide card long reason not clipped vertically");
          assert.equal(cardClipped.x, false, "Decide card long reason not clipped horizontally");
          assert.notEqual(cardClipped.ov, "ellipsis", "Decide card long reason not ellipsized");
        });
      } finally {
        await withStepTimeout("context.close", () => context.close(), 5_000).catch(() => {});
      }
    });
  });
}
