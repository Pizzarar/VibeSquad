// @ui-bois idea-1339 L2 UX fix (UX review C1): a real mouse click on the lane menu's "Crunch: … ▸" item must open the
// Inherit/On/Off submenu (not close the menu), and picking a choice must close it. Drives the real app (?demo) in headless Chromium.
// Skips when no Playwright/Chromium is available (a skip is not a pass).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, ensureDist, findBrowser, resolvePlaywright, browserSkipReason } from "../scripts/ui-overlap/env.mjs";

let pw, exe, server, baseUrl, browser, unavailable;
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };

before(async () => {
  pw = resolvePlaywright({ npx: false });
  exe = findBrowser();
  const why = browserSkipReason({ pw, exe });
  if (why) { unavailable = why; return; }
  await ensureDist();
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
  browser = await pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"] });
});
after(async () => {
  await browser?.close();
  await new Promise((r) => (server ? server.close(r) : r()));
});

for (const how of ["click", "enter"]) {
  test(`lane menu Crunch item opens the submenu on ${how} and a choice closes the menu`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
    await context.addInitScript(`try{ localStorage.setItem("vs.vibePicked","1"); }catch{}`);
    const page = await context.newPage();
    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e)));
    await page.goto(`${baseUrl}/?demo=&team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".boring-sidebar", { timeout: 20000 });
    await page.waitForTimeout(900);
    const menu = page.locator('[data-testid="custom-context-menu"]');
    const crunch = menu.getByRole("menuitem", { name: /^Crunch:/ });
    // Right-click lane rows until one opens a menu carrying the Crunch item (hub / pin-less rows have none).
    const lines = page.locator(".boring-sidebar .boring-conv-line");
    const n = await lines.count();
    let found = false;
    for (let i = 0; i < n && !found; i++) {
      await page.keyboard.press("Escape");
      await lines.nth(i).click({ button: "right" });
      await page.waitForTimeout(150);
      found = (await crunch.count()) > 0;
    }
    await crunch.waitFor({ timeout: 5000 });
    assert.ok(found, `a lane menu with the Crunch item opens (${n} rows tried)`);
    if (how === "click") await crunch.click();
    else { await crunch.focus(); await page.keyboard.press("Enter"); }
    assert.equal(await menu.count(), 1, `${how}: menu stays open on the submenu`);
    const labels = (await menu.getByRole("menuitem").allTextContents()).map((s) => s.trim());
    assert.match(labels[0], /^Crunch for /, `heading names the lane: ${labels}`);
    assert.ok(labels.some((l) => /^✓? ?Inherit/.test(l)) && labels.includes("On") && labels.includes("Off"), `Inherit/On/Off present: ${labels}`);
    // n3: both mouse click and keyboard Enter move focus to the first enabled submenu choice
    const focused = await page.evaluate(() => {
      const m = document.querySelector('[data-testid="custom-context-menu"]');
      const firstEnabled = m?.querySelector('[role="menuitem"]:not(:disabled)');
      return {
        inMenu: Boolean(m && document.activeElement && m.contains(document.activeElement)),
        isFirstEnabled: Boolean(firstEnabled && document.activeElement === firstEnabled),
        text: document.activeElement?.textContent?.trim() ?? null,
      };
    });
    assert.equal(focused.inMenu, true, `${how}: focus moves into submenu (got ${JSON.stringify(focused)})`);
    assert.equal(focused.isFirstEnabled, true, `${how}: focus lands on first enabled submenu choice (got ${JSON.stringify(focused)})`);
    await menu.getByRole("menuitem", { name: "On", exact: true }).click();
    assert.equal(await menu.count(), 0, "picking a choice closes the menu");
    assert.deepEqual(errs, []);
    await context.close();
  });
}
