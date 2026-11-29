// @ui-bois idea-1339 L2 UX fix (UX review C1): a real mouse click on the lane menu's "Crunch: … ▸" item must open the
// Inherit/On/Off submenu (not close the menu), and picking a choice must close it. Drives the real app (?demo) in headless Chromium.
// Skips when no Playwright/Chromium is available (a skip is not a pass).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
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
    // n3 + m9: keyboard Enter focuses the first enabled choice; mouse click focuses the hovered enabled choice (if any) else first enabled
    const focused = await page.evaluate(() => {
      const m = document.querySelector('[data-testid="custom-context-menu"]');
      const enabled = [...(m?.querySelectorAll('[role="menuitem"]:not(:disabled)') ?? [])];
      const hoveredEnabled = enabled.find((b) => b.matches(":hover")) ?? null;
      return {
        inMenu: Boolean(m && document.activeElement && m.contains(document.activeElement)),
        isFirstEnabled: Boolean(enabled[0] && document.activeElement === enabled[0]),
        matchesHovered: hoveredEnabled ? document.activeElement === hoveredEnabled : Boolean(enabled[0] && document.activeElement === enabled[0]),
        text: document.activeElement?.textContent?.trim() ?? null,
      };
    });
    assert.equal(focused.inMenu, true, `${how}: focus moves into submenu (got ${JSON.stringify(focused)})`);
    if (how === "enter") {
      assert.equal(focused.isFirstEnabled, true, `enter: focus lands on first enabled submenu choice (got ${JSON.stringify(focused)})`);
    } else {
      assert.equal(focused.matchesHovered, true, `click: focus matches hovered enabled choice or falls back to first enabled (got ${JSON.stringify(focused)})`);
    }
    await menu.getByRole("menuitem", { name: "On", exact: true }).click();
    assert.equal(await menu.count(), 0, "picking a choice closes the menu");
    assert.deepEqual(errs, []);
    await context.close();
  });
}

test("m9: mouse-opening the Crunch submenu keeps hover == focus (stationary and on pointer move) so Enter writes the highlighted choice", async (t) => {
  if (unavailable) return t.skip(unavailable);
  const exampleReg = JSON.parse(readFileSync(path.join(REPO_ROOT, "teams.example.json"), "utf8"));
  // Set Squad on and Plugins lane explicitly Off so the submenu has two enabled rows ("Inherit (Squad on)" and "On").
  const vs = exampleReg.teams.find((tm) => tm.id === "vibesquad");
  vs.vibeMode = true;
  vs.lanes.find((l) => l.id === "plugins").crunch = false;
  let reg = { ...exampleReg, revision: "m9-1" };
  let rev = 1;
  const writes = [];

  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  await context.addInitScript(`try{ localStorage.setItem("vs.vibePicked","1"); }catch{}`);
  const routeTeams = async (route) => {
    const req = route.request();
    if (req.method() === "GET") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(reg) });
    }
    const body = JSON.parse(req.postData() || "{}");
    writes.push(body);
    if (Array.isArray(body.teams)) reg = { ...reg, teams: body.teams };
    reg.revision = `m9-${++rev}`;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, revision: reg.revision, teams: reg.teams }) });
  };
  await context.route("**/api/teams", routeTeams);
  await context.route("**/__vibesquad/teams", routeTeams);

  const page = await context.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(`${baseUrl}/?demo=&team=vibesquad`, { waitUntil: "domcontentloaded" });
  // Wait until /api/teams has applied (Plugins shows its "Off" override mark under Squad on).
  await page.waitForSelector('[data-testid="boring-lane-crunch-plugins"]', { timeout: 20000 });

  const menuBtn = page.locator('[data-testid="boring-lane-menu-plugins"]');
  const menu = page.locator('[data-testid="custom-context-menu"]');

  const readMenuState = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="custom-context-menu"] [role="menuitem"]')].map((b) => {
        const bg = getComputedStyle(b).backgroundColor;
        return {
          text: b.textContent?.trim() ?? "",
          disabled: b.hasAttribute("disabled"),
          focused: b === document.activeElement,
          hovered: b.matches(":hover"),
          highlighted: bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent",
        };
      }),
    );

  // 1. Stationary pointer repro (m9): click "Crunch: Off ▸" near its bottom edge so the cursor lands over "On" (2nd enabled row, not 1st "Inherit"),
  // then press Enter WITHOUT moving the mouse. Focus + highlight must be on "On" and Enter must write crunch: true (not Inherit).
  await menuBtn.scrollIntoViewIfNeeded();
  await menuBtn.click();
  const parent = menu.getByRole("menuitem", { name: /^Crunch: Off/ });
  await parent.waitFor({ timeout: 5000 });
  const pb = await parent.boundingBox();
  await page.mouse.click(pb.x + pb.width / 2, pb.y + pb.height - 2);
  await page.waitForTimeout(150);

  const afterOpen = await readMenuState();
  const hoveredAfterOpen = afterOpen.filter((r) => !r.disabled && r.hovered);
  const focusedAfterOpen = afterOpen.filter((r) => r.focused);
  const highlightedAfterOpen = afterOpen.filter((r) => r.highlighted);
  assert.equal(focusedAfterOpen.length, 1, `one focused submenu row: ${JSON.stringify(afterOpen)}`);
  assert.equal(focusedAfterOpen[0].text, "On", `stationary pointer sits on 2nd enabled row ("On") and focuses it: ${JSON.stringify(afterOpen)}`);
  assert.equal(hoveredAfterOpen.length, 1, `one hovered enabled submenu row: ${JSON.stringify(afterOpen)}`);
  assert.equal(focusedAfterOpen[0].text, hoveredAfterOpen[0].text, `stationary pointer: focused row equals hovered row (${JSON.stringify(afterOpen)})`);
  assert.deepEqual(
    highlightedAfterOpen.map((r) => r.text),
    ["On"],
    `highlighted row matches Enter target (${JSON.stringify(afterOpen)})`,
  );

  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  assert.equal(await menu.count(), 0, "Enter without moving mouse closes submenu");
  assert.equal(writes.length, 1, "Enter performs one registry write");
  assert.equal(
    writes[0].teams.find((tm) => tm.id === "vibesquad").lanes.find((l) => l.id === "plugins").crunch,
    true,
    "Enter without moving mouse wrote the hovered/highlighted row (On -> crunch: true, not Inherit)",
  );

  // 2. Re-open submenu and move the pointer across enabled rows: focus + highlight follow the pointer so hover == focus, and Enter writes the hovered row.
  await menuBtn.click();
  const parent2 = menu.getByRole("menuitem", { name: /^Crunch:/ });
  await parent2.waitFor({ timeout: 5000 });
  await parent2.click();
  await page.waitForTimeout(150);

  const inheritItem = menu.getByRole("menuitem", { name: /^Inherit/ });
  const offItem = menu.getByRole("menuitem", { name: "Off", exact: true });
  await inheritItem.hover();
  let state = await readMenuState();
  assert.equal(state.find((r) => r.focused)?.text, "Inherit (Squad on)", `hovering Inherit focuses Inherit: ${JSON.stringify(state)}`);
  assert.deepEqual(state.filter((r) => r.highlighted).map((r) => r.text), ["Inherit (Squad on)"], `only Inherit is highlighted: ${JSON.stringify(state)}`);

  await offItem.hover();
  state = await readMenuState();
  assert.equal(state.find((r) => r.focused)?.text, "Off", `hovering Off focuses Off: ${JSON.stringify(state)}`);
  assert.deepEqual(state.filter((r) => r.highlighted).map((r) => r.text), ["Off"], `only Off is highlighted: ${JSON.stringify(state)}`);

  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  assert.equal(await menu.count(), 0, "Enter closes the submenu");
  assert.equal(writes.length, 2, "second Enter performs one registry write");
  const writtenPlugins = writes.at(-1).teams.find((tm) => tm.id === "vibesquad").lanes.find((l) => l.id === "plugins");
  assert.equal(writtenPlugins.crunch, false, "Enter wrote the hovered/focused row (Off -> crunch: false)");

  assert.deepEqual(errs, []);
  await context.close();
});
