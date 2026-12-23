// @ui-bois idea-1339 L2 UX fix (UX review C1): a real mouse click on the lane menu's "Crunch: … ▸" item must open the
// Inherit/On/Off submenu (not close the menu), and picking a choice must close it. Drives the real app (?demo) in headless Chromium.
// Skips when no Playwright/Chromium is available (a skip is not a pass).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const STEP_MS = 30_000;
const TEST_MS = 120_000;
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };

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

const withCrunchSession = (t, fn) =>
  withBrowserSession(
    {
      signal: t.signal,
      workTimeoutMs: TEST_MS,
      chromium: pw.chromium,
      exe,
      serve: serveStaticDist,
      stepTimeoutMs: STEP_MS,
    },
    fn,
  );

async function waitWrites(writes, count, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (writes.length < count && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

for (const how of ["click", "enter"]) {
  test(`lane menu Crunch item opens the submenu on ${how} and a choice closes the menu`, { skip }, async (t) => {
    await withCrunchSession(t, async ({ baseUrl, step, openPage }) => {
      const { context, page } = await openPage({
        label: `crunch-submenu-${how}`,
        contextOptions: { viewport: { width: 1920, height: 1080 } },
        initScript: `try{ localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); }catch{}`,
        routes: false,
        url: null,
        defaultTimeout: STEP_MS,
      });
      const errs = [];
      page.on("pageerror", (e) => errs.push(String(e)));
      await step("goto demo vibesquad", async () => {
        await page.goto(`${baseUrl}/?demo=&team=vibesquad`, { waitUntil: "domcontentloaded", timeout: STEP_MS });
        await page.waitForSelector(".boring-station-bar", { timeout: 20000 });
        await page.locator('[data-testid="boring-project-view"] [data-testid^="boring-lane-menu-"]').first().waitFor({ state: "attached", timeout: 20000 });
      });
      const menu = page.locator('[data-testid="custom-context-menu"]');
      const crunch = menu.getByRole("menuitem", { name: /^Crunch:/ });
      // Right-click lane rows until one opens a menu carrying the Crunch item (hub / pin-less rows have none).
      await step(`open Crunch submenu via ${how} and pick On`, async () => {
        const lines = page.locator(".boring-project-lane-head");
        const n = await lines.count();
        let found = false;
        for (let i = 0; i < n && !found; i++) {
          await page.keyboard.press("Escape");
          await lines.nth(i).click({ button: "right" });
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
          found = (await crunch.count()) > 0;
        }
        await crunch.waitFor({ timeout: 5000 });
        assert.ok(found, `a lane menu with the Crunch item opens (${n} rows tried)`);
        if (how === "click") await crunch.click();
        else { await crunch.focus(); await page.keyboard.press("Enter"); }
        await menu.getByRole("menuitem", { name: /^Crunch for / }).waitFor({ timeout: 5000 });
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
        await menu.waitFor({ state: "detached", timeout: 5000 });
        assert.equal(await menu.count(), 0, "picking a choice closes the menu");
        assert.deepEqual(errs, []);
      });
      await step("context.close", () => context.close());
    });
  });
}

test("m9: mouse-opening the Crunch submenu keeps hover == focus (stationary and on pointer move) so Enter writes the highlighted choice", { skip }, async (t) => {
  await withCrunchSession(t, async ({ baseUrl, step, openPage }) => {
    const exampleReg = JSON.parse(readFileSync(path.join(REPO_ROOT, "teams.example.json"), "utf8"));
    // Set Squad on and Plugins lane explicitly Off so the submenu has two enabled rows ("Inherit (Squad on)" and "On").
    const vs = exampleReg.teams.find((tm) => tm.id === "vibesquad");
    vs.vibeMode = true;
    vs.lanes.find((l) => l.id === "plugins").crunch = false;
    let reg = { ...exampleReg, revision: "m9-1" };
    let rev = 1;
    const writes = [];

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

    const { context, page } = await openPage({
      label: "crunch-m9",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: `try{ localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); }catch{}`,
      routes: false,
      routeHandlers: [
        ["**/api/teams", routeTeams],
        ["**/__vibesquad/teams", routeTeams],
      ],
      url: null,
      defaultTimeout: STEP_MS,
    });
    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e)));
    await step("goto demo vibesquad and wait for plugins crunch override", async () => {
      await page.goto(`${baseUrl}/?demo=&team=vibesquad`, { waitUntil: "domcontentloaded", timeout: STEP_MS });
      // Wait until /api/teams has applied (Plugins shows its "Off" override mark under Squad on).
      await page.waitForSelector('[data-testid="boring-lane-crunch-ov-plugins"]', { timeout: 20000 });
    });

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

    // 1. Click the part of "Crunch: Off ▸" that overlaps "On" after the submenu opens.
    // The project page places the parent menu so the lower part of the trigger overlaps On.
    // Press Enter without moving the pointer. Focus and highlight must match "On" and Enter must write crunch: true.
    await step("m9 stationary pointer submenu open + Enter", async () => {
      await menuBtn.scrollIntoViewIfNeeded();
      await menuBtn.click();
      const parent = menu.getByRole("menuitem", { name: /^Crunch: Off/ });
      await parent.waitFor({ timeout: 5000 });
      const pb = await parent.boundingBox();
      await page.mouse.click(pb.x + pb.width / 2, pb.y + pb.height * 0.85);
      await menu.getByRole("menuitem", { name: /^Crunch for / }).waitFor({ timeout: 5000 });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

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
      await menu.waitFor({ state: "detached", timeout: 5000 });
      await waitWrites(writes, 1);
      assert.equal(await menu.count(), 0, "Enter without moving mouse closes submenu");
      assert.equal(writes.length, 1, "Enter performs one registry write");
      assert.equal(
        writes[0].teams.find((tm) => tm.id === "vibesquad").lanes.find((l) => l.id === "plugins").crunch,
        true,
        "Enter without moving mouse wrote the hovered/highlighted row (On -> crunch: true, not Inherit)",
      );
    });

    // 2. Re-open submenu and move the pointer across enabled rows: focus + highlight follow the pointer so hover == focus, and Enter writes the hovered row.
    await step("m9 pointer move across submenu rows + Enter", async () => {
      await menuBtn.click();
      const parent2 = menu.getByRole("menuitem", { name: /^Crunch:/ });
      await parent2.waitFor({ timeout: 5000 });
      await parent2.click();
      await menu.getByRole("menuitem", { name: /^Crunch for / }).waitFor({ timeout: 5000 });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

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
      await menu.waitFor({ state: "detached", timeout: 5000 });
      await waitWrites(writes, 2);
      assert.equal(await menu.count(), 0, "Enter closes the submenu");
      assert.equal(writes.length, 2, "second Enter performs one registry write");
      const writtenPlugins = writes.at(-1).teams.find((tm) => tm.id === "vibesquad").lanes.find((l) => l.id === "plugins");
      assert.equal(writtenPlugins.crunch, false, "Enter wrote the hovered/focused row (Off -> crunch: false)");

      assert.deepEqual(errs, []);
    });
    await step("context.close", () => context.close());
  });
});

test("idea-1353: right-click menu leaves a focused textarea alone on hover, and Escape returns focus to it (not <body>)", { skip }, async (t) => {
  await withCrunchSession(t, async ({ baseUrl, step, openPage }) => {
    const { context, page } = await openPage({
      label: "idea-1353",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: `try{ localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); }catch{}`,
      routes: false,
      url: null,
      defaultTimeout: STEP_MS,
    });
    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e)));
    await step("goto demo vibesquad", async () => {
      await page.goto(`${baseUrl}/?demo=&team=vibesquad`, { waitUntil: "domcontentloaded", timeout: STEP_MS });
      await page.waitForSelector(".boring-station-bar", { timeout: 20000 });
      await page.locator('[data-testid="boring-lane-row-plugins"] .boring-project-lane-head .boring-lane-cell').waitFor({ state: "visible", timeout: 20000 });
    });
    await step("verify right-click hover preserves textarea focus and Escape restores pre-menu element", async () => {
      // A focused field outside the menu.
      await page.evaluate(() => {
        const ta = document.createElement("textarea");
        ta.id = "polish-ta";
        ta.style.cssText = "position:fixed;right:10px;bottom:10px;width:200px;height:60px;z-index:1";
        document.body.appendChild(ta);
        ta.focus();
      });
      const row = page.locator('[data-testid="boring-lane-menu-plugins"]');
      await row.scrollIntoViewIfNeeded();
      // A real right-click on a button moves focus on mousedown; suppress that so the menu opens while the textarea keeps focus (the host must not move it either).
      await page.evaluate(() => document.querySelector('[data-testid="boring-lane-row-plugins"] .boring-project-lane-head .boring-lane-cell').addEventListener("mousedown", (e) => e.preventDefault()));
      await page.locator('[data-testid="boring-lane-row-plugins"] .boring-project-lane-head .boring-lane-cell').click({ button: "right" });
      const menu = page.locator('[data-testid="custom-context-menu"]');
      await menu.waitFor({ timeout: 5000 });
      assert.equal(await page.evaluate(() => document.activeElement?.id), "polish-ta", "mouse open leaves focus in the textarea");
      await menu.getByRole("menuitem").first().hover();
      await menu.getByRole("menuitem").nth(1).hover();
      assert.equal(await page.evaluate(() => document.activeElement?.id), "polish-ta", "hovering rows does not steal focus from the textarea");
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached", timeout: 5000 });
      assert.equal(await menu.count(), 0, "Escape closes the menu");
      assert.equal(await page.evaluate(() => document.activeElement?.id), "polish-ta", "focus still on the textarea after Escape");

      // Mouse open from a non-field, hover into the menu (focus enters the menu), Escape: focus must not land on <body>.
      await page.evaluate(() => { const b = document.querySelector('[data-testid="boring-lane-menu-plugins"]'); b.focus(); window.__prev = document.activeElement; });
      await page.locator('[data-testid="boring-lane-row-plugins"] .boring-project-lane-head .boring-lane-cell').click({ button: "right" });
      await menu.waitFor({ timeout: 5000 });
      await menu.getByRole("menuitem").nth(1).hover(); // row 0 ("Stop All Running") is disabled
      assert.equal(await page.evaluate(() => !!document.activeElement?.closest('[data-testid="custom-context-menu"]')), true, "hover focuses a row when focus was not in a field");
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached", timeout: 5000 });
      assert.equal(await page.evaluate(() => document.activeElement === document.body), false, "focus is not on <body> after Escape");
      assert.equal(await page.evaluate(() => document.activeElement === window.__prev), true, "focus returned to the pre-menu element");
      assert.deepEqual(errs, []);
    });
    await step("context.close", () => context.close());
  });
});

test("m5/n4: marked lane row mark is a glyph-only 10px mark on a narrow project card and keeps aria-label", { skip }, async (t) => {
  await withCrunchSession(t, async ({ baseUrl, step, openPage }) => {
    const exampleReg = JSON.parse(readFileSync(path.join(REPO_ROOT, "teams.example.json"), "utf8"));
    exampleReg.teams.find((tm) => tm.id === "vibesquad").vibeMode = true;
    exampleReg.teams.find((tm) => tm.id === "vibesquad").lanes.find((l) => l.id === "plugins").crunch = false;
    const out = {};
    const r = async (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...exampleReg, revision: "p1" }) });
    for (const [name, vw] of [["narrow", 1920], ["wide", 3200]]) {
      const { context, page } = await openPage({
        label: `m5-n4-${name}`,
        contextOptions: { viewport: { width: vw, height: 1080 } },
        initScript: `try{ localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); }catch{}`,
        routes: false,
        routeHandlers: [
          ["**/api/teams", r],
          ["**/__vibesquad/teams", r],
        ],
        url: `${baseUrl}/?demo=&team=vibesquad`,
        defaultTimeout: STEP_MS,
      });
      out[name] = await step(`m5-n4-${name}: measure crunch mark`, async () => {
        await page.waitForSelector('[data-testid="boring-lane-crunch-ov-plugins"]', { timeout: 20000 });
        return page.evaluate((width) => {
          const m = document.querySelector('[data-testid="boring-lane-crunch-ov-plugins"]');
          m.closest(".boring-project-lane").style.width = width + "px";
          const w = m.querySelector(".boring-lane-crunch-word");
          const g = m.querySelector(".boring-lane-crunch-glyph");
          return { aria: m.getAttribute("aria-label"), wordShown: getComputedStyle(w).display !== "none", glyphW: g.getBoundingClientRect().width, markW: m.getBoundingClientRect().width, card: m.closest(".boring-project-lane").getBoundingClientRect().width };
        }, name === "narrow" ? 300 : 500);
      });
      await step(`m5-n4-${name}: context.close`, () => context.close());
    }
    assert.equal(out.narrow.aria, "Crunch off");
    assert.equal(out.narrow.wordShown, false, JSON.stringify(out));
    assert.ok(out.narrow.markW <= 18, `narrow mark is glyph-sized: ${JSON.stringify(out)}`);
    assert.equal(out.wide.wordShown, true, `wide project card keeps glyph + word: ${JSON.stringify(out)}`);
  });
});

test("idea-1356 m10: composer typing -> right-click timeline message -> Escape keeps typing in composer, and message text selection still works", { skip }, async (t) => {
  await withCrunchSession(t, async ({ baseUrl, step, openPage }) => {
    const { context, page } = await openPage({
      label: "idea-1356-m10",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: `try{ localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); }catch{}`,
      routes: false,
      url: null,
      defaultTimeout: STEP_MS,
    });
    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e)));
    const composer = page.locator("textarea").first();
    const msg = page.locator(".tl.tl-assistant, .tl.tl-user").last();
    await step("goto demo-impl-1 chat", async () => {
      await page.goto(`${baseUrl}/?demo=&agent=demo-impl-1`, { waitUntil: "domcontentloaded", timeout: STEP_MS });
      await composer.waitFor({ timeout: 20000 });
      await msg.waitFor({ timeout: 20000 });
    });

    await step("composer focus survives message right-click + Escape / Copy Agent ID + text selection", async () => {
      // Focus composer and type a draft.
      await composer.click();
      await page.keyboard.type("hello ");
      assert.equal(await composer.inputValue(), "hello ");
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), "TEXTAREA");

      // Right-click a timeline message (without suppressing mousedown), then press Escape.
      await msg.scrollIntoViewIfNeeded();
      await msg.click({ button: "right" });
      const menu = page.locator('[data-testid="custom-context-menu"]');
      await menu.waitFor({ timeout: 5000 });
      assert.ok((await menu.getByRole("menuitem", { name: "Copy Agent ID" }).count()) === 1, "message context menu opened");

      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached", timeout: 5000 });
      assert.equal(await menu.count(), 0, "Escape closes the message context menu");
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), "TEXTAREA", "Escape restores focus to composer textarea (not <body>)");

      // Continued typing must land in the composer with the draft intact.
      await page.keyboard.type("world");
      assert.equal(await composer.inputValue(), "hello world", "typing after Escape appends to composer draft");

      // Picking a non-focus-moving item ("Copy Agent ID") from the message context menu also restores composer focus (m10 + m11).
      await msg.click({ button: "right" });
      await menu.waitFor({ timeout: 5000 });
      await menu.getByRole("menuitem", { name: "Copy Agent ID" }).click();
      await menu.waitFor({ state: "detached", timeout: 5000 });
      assert.equal(await menu.count(), 0, "picking Copy Agent ID closes menu");
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), "TEXTAREA", "picking Copy Agent ID restores focus to composer");
      await page.keyboard.type("!");
      assert.equal(await composer.inputValue(), "hello world!", "typing after Copy Agent ID lands in composer");

      // Message text selection still works (mouse drag selects text, and right-clicking keeps selection so "Copy" appears).
      const box = await msg.boundingBox();
      assert.ok(box && box.width > 40 && box.height > 10, "message has measurable box");
      await page.mouse.move(box.x + 12, box.y + 12);
      await page.mouse.down();
      await page.mouse.move(box.x + Math.min(120, box.width - 12), box.y + 12, { steps: 6 });
      await page.mouse.up();
      const selLen = await page.evaluate(() => (window.getSelection()?.toString() ?? "").trim().length);
      assert.ok(selLen > 0, `dragging on a timeline message selects text (len=${selLen})`);
      await msg.click({ button: "right" });
      await menu.waitFor({ timeout: 5000 });
      assert.equal(await menu.getByRole("menuitem", { name: "Copy", exact: true }).count(), 1, "right-clicking selected message text shows Copy item");
      await page.keyboard.press("Escape");

      assert.deepEqual(errs, []);
    });
    await step("context.close", () => context.close());
  });
});

test("idea-1356 m11: picking a ctx-menu item by mouse or keyboard restores focus to anchor, without clobbering focus-moving actions", { skip }, async (t) => {
  await withCrunchSession(t, async ({ baseUrl, step, openPage }) => {
    const exampleReg = JSON.parse(readFileSync(path.join(REPO_ROOT, "teams.example.json"), "utf8"));
    const vs = exampleReg.teams.find((tm) => tm.id === "vibesquad");
    vs.vibeMode = true;
    vs.lanes.find((l) => l.id === "plugins").crunch = false;
    let reg = { ...exampleReg, revision: "m11-1" };
    let rev = 1;

    const routeTeams = async (route) => {
      const req = route.request();
      if (req.method() === "GET") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(reg) });
      const body = JSON.parse(req.postData() || "{}");
      if (Array.isArray(body.teams)) reg = { ...reg, teams: body.teams };
      reg.revision = `m11-${++rev}`;
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, revision: reg.revision, teams: reg.teams }) });
    };

    const { context, page } = await openPage({
      label: "idea-1356-m11",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: `try{ localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); }catch{}`,
      routes: false,
      routeHandlers: [
        ["**/api/teams", routeTeams],
        ["**/__vibesquad/teams", routeTeams],
      ],
      url: null,
      defaultTimeout: STEP_MS,
    });
    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e)));
    await step("goto demo vibesquad", async () => {
      await page.goto(`${baseUrl}/?demo=&team=vibesquad`, { waitUntil: "domcontentloaded", timeout: STEP_MS });
      await page.waitForSelector('[data-testid="boring-lane-crunch-ov-plugins"]', { timeout: 20000 });
    });

    const menuBtn = page.locator('[data-testid="boring-lane-menu-plugins"]');
    const menu = page.locator('[data-testid="custom-context-menu"]');

    await step("mouse pick, keyboard pick, and confirm modal focus handling", async () => {
      await menuBtn.scrollIntoViewIfNeeded();

      // 1. Mouse pick through submenu -> focus returns to the ⋯ button (not <body>).
      await menuBtn.click();
      await menu.getByRole("menuitem", { name: /^Crunch:/ }).click();
      await menu.getByRole("menuitem", { name: "On", exact: true }).click();
      await menu.waitFor({ state: "detached", timeout: 5000 });
      assert.equal(await menu.count(), 0, "mouse pick closes menu");
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
        "boring-lane-menu-plugins",
        "mouse pick returns focus to the ⋯ button",
      );

      // 2. Keyboard pick through submenu (Enter -> ArrowDown -> ArrowRight -> ArrowDown -> Enter) -> focus returns to the ⋯ button.
      await menuBtn.focus();
      await page.keyboard.press("Enter");
      await menu.waitFor({ timeout: 5000 });
      // Row 0 ("Stop All Running") is disabled; first enabled is Crunch. Ensure focus is on Crunch then open submenu.
      const crunchFocused = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
      assert.match(crunchFocused, /^Crunch:/, `keyboard open focuses Crunch item (got ${crunchFocused})`);
      await page.keyboard.press("ArrowRight");
      await menu.getByRole("menuitem", { name: /^Crunch for / }).waitFor({ timeout: 5000 });
      // First enabled in submenu is Inherit; ArrowDown moves to Off (since On is currently active/disabled).
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await menu.waitFor({ state: "detached", timeout: 5000 });
      assert.equal(await menu.count(), 0, "keyboard pick closes menu");
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
        "boring-lane-menu-plugins",
        "keyboard pick returns focus to the ⋯ button",
      );

      // 3. Action that opens a modal ("Kill / remove lane…"): focus is NOT clobbered back to the ⋯ button.
      await menuBtn.click();
      await menu.getByRole("menuitem", { name: /Kill \/ remove lane/ }).click();
      const removeModalBtn = page.locator('[data-testid="pin-remove-plugins"]');
      await removeModalBtn.waitFor({ timeout: 5000 });
      const activeDuringModal = await page.evaluate(() => ({
        testId: document.activeElement?.getAttribute("data-testid") ?? null,
        inModal: Boolean(document.activeElement?.closest(".modal, [role='dialog'], [role='alertdialog']")),
      }));
      assert.notEqual(activeDuringModal.testId, "boring-lane-menu-plugins", `modal action does not clobber focus back to ⋯ button (${JSON.stringify(activeDuringModal)})`);
      await page.keyboard.press("Escape");
      await removeModalBtn.waitFor({ state: "detached", timeout: 5000 });
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
        "boring-lane-menu-plugins",
        "Escaping the confirm modal returns focus to the ⋯ button",
      );

      assert.deepEqual(errs, []);
    });
    await step("context.close", () => context.close());
  });
});

test("idea-1359: stale right-click focus is not restored by a later keyboard-opened menu, and hidden prevFocus is skipped", { skip }, async (t) => {
  await withCrunchSession(t, async ({ baseUrl, step, openPage }) => {
    const { context, page } = await openPage({
      label: "idea-1359-stale",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: `try{ localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); }catch{}`,
      routes: false,
      url: null,
      defaultTimeout: STEP_MS,
    });
    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e)));
    const menuBtn = page.locator('[data-testid="boring-lane-menu-plugins"]');
    const menu = page.locator('[data-testid="custom-context-menu"]');
    await step("goto demo vibesquad", async () => {
      await page.goto(`${baseUrl}/?demo=&team=vibesquad`, { waitUntil: "domcontentloaded", timeout: STEP_MS });
      await menuBtn.waitFor({ timeout: 20000 });
      await menuBtn.scrollIntoViewIfNeeded();
    });

    await step("verify stale right-click focus cleared and hidden prevFocus skipped", async () => {
      // 1. Focus an unrelated element, then right-click a plain area that opens NO app menu (native menu path).
      await page.evaluate(() => {
        const btn = document.createElement("button");
        btn.id = "stale-rc-btn";
        btn.textContent = "Stale";
        btn.style.cssText = "position:fixed;right:10px;bottom:80px;z-index:20";
        document.body.appendChild(btn);
        const blank = document.createElement("div");
        blank.id = "no-menu-target";
        blank.textContent = "Blank";
        blank.style.cssText = "position:fixed;right:10px;bottom:130px;width:80px;height:30px;z-index:20";
        document.body.appendChild(blank);
        btn.focus();
      });
      assert.equal(await page.evaluate(() => document.activeElement?.id), "stale-rc-btn", "precondition: stale button is focused");
      await page.locator("#no-menu-target").click({ button: "right" });
      // Flush the onContextMenu macrotask timer that clears preRightClickFocus when no app menu opened.
      await page.evaluate(() => new Promise((r) => setTimeout(r, 0)));
      assert.equal(await menu.count(), 0, "right-clicking blank area opens no app context menu");
      assert.equal(await page.evaluate(() => document.activeElement === document.body), true, "right-click on non-focusable area blurred focus to <body>");

      // Open an app context menu with keyboard-style click (0,0) while <body> is active: stale preRightClickFocus must NOT be restored.
      await page.evaluate(() => document.querySelector('[data-testid="boring-lane-menu-plugins"]').click());
      await menu.waitFor({ timeout: 5000 });
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached", timeout: 5000 });
      assert.equal(await menu.count(), 0, "Escape closes keyboard-opened menu");
      const afterStale = await page.evaluate(() => ({
        id: document.activeElement?.id ?? null,
        testId: document.activeElement?.getAttribute("data-testid") ?? null,
      }));
      assert.notEqual(afterStale.id, "stale-rc-btn", `stale right-click focus was not restored (${JSON.stringify(afterStale)})`);
      assert.equal(afterStale.testId, "boring-lane-menu-plugins", `Escape falls back to the menu anchor (${JSON.stringify(afterStale)})`);

      // 2. Right-click opens an app menu capturing a focused textarea, which is then hidden before Escape: hidden prevFocus is skipped.
      await page.evaluate(() => {
        const ta = document.createElement("textarea");
        ta.id = "hide-me-ta";
        ta.style.cssText = "position:fixed;right:10px;bottom:10px;width:160px;height:40px;z-index:20";
        document.body.appendChild(ta);
        ta.focus();
      });
      await page.evaluate(() => document.querySelector('[data-testid="boring-lane-row-plugins"] .boring-project-lane-head .boring-lane-cell').addEventListener("mousedown", (e) => e.preventDefault()));
      await page.locator('[data-testid="boring-lane-row-plugins"] .boring-project-lane-head .boring-lane-cell').click({ button: "right" });
      await menu.waitFor({ timeout: 5000 });
      await page.evaluate(() => { document.getElementById("hide-me-ta").style.display = "none"; });
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached", timeout: 5000 });
      assert.equal(await menu.count(), 0, "Escape closes menu after prevFocus became hidden");
      const afterHidden = await page.evaluate(() => ({
        tag: document.activeElement?.tagName ?? null,
        id: document.activeElement?.id ?? null,
        testId: document.activeElement?.getAttribute("data-testid") ?? null,
      }));
      assert.notEqual(afterHidden.id, "hide-me-ta", `hidden prevFocus is skipped (${JSON.stringify(afterHidden)})`);
      assert.equal(afterHidden.testId, "boring-lane-menu-plugins", `falls back to visible row ⋯ button (${JSON.stringify(afterHidden)})`);

      assert.deepEqual(errs, []);
    });
    await step("context.close", () => context.close());
  });
});

test("idea-1359: item action that moves focus asynchronously ends on the new target (not pulled back to anchor)", { skip }, async (t) => {
  await withCrunchSession(t, async ({ baseUrl, step, openPage }) => {
    const { context, page } = await openPage({
      label: "idea-1359-async",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: `try{ localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); }catch{}`,
      routes: false,
      url: null,
      defaultTimeout: STEP_MS,
    });
    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e)));
    const composer = page.locator("textarea").first();
    const msg = page.locator(".tl.tl-assistant, .tl.tl-user").last();
    await step("goto demo-impl-1 chat", async () => {
      await page.goto(`${baseUrl}/?demo=&agent=demo-impl-1`, { waitUntil: "domcontentloaded", timeout: STEP_MS });
      await composer.waitFor({ timeout: 20000 });
      await msg.waitFor({ timeout: 20000 });
    });

    await step("verify async Command Palette and macrotask input keep focus", async () => {
      // Focus composer so ContextMenuHost captures it as prevFocus on right-click.
      await composer.click();
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), "TEXTAREA");

      // 1. Item action opens the real Command Palette via setState (vs:open-overlay -> setMode("palette") -> <input autoFocus> after render).
      await page.evaluate(() => {
        const clip = navigator.clipboard ?? {};
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            ...clip,
            writeText: () => {
              window.dispatchEvent(new CustomEvent("vs:open-overlay", { detail: "palette" }));
              return Promise.resolve();
            },
          },
        });
      });
      await msg.scrollIntoViewIfNeeded();
      await msg.click({ button: "right" });
      const menu = page.locator('[data-testid="custom-context-menu"]');
      await menu.waitFor({ timeout: 5000 });
      await menu.getByRole("menuitem", { name: "Copy Agent ID", exact: true }).click();
      const paletteInput = page.locator('[data-testid="command-palette-input"]');
      await paletteInput.waitFor({ timeout: 5000 });
      await menu.waitFor({ state: "detached", timeout: 5000 });
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "command-palette-input",
        null,
        { timeout: 5000 },
      );

      assert.equal(await menu.count(), 0, "menu closed after picking item");
      const activePalette = await page.evaluate(() => ({
        tag: document.activeElement?.tagName ?? null,
        testId: document.activeElement?.getAttribute("data-testid") ?? null,
        inPalette: Boolean(document.activeElement?.closest('[data-testid="command-palette"]')),
      }));
      assert.equal(activePalette.testId, "command-palette-input", `async Command Palette input keeps focus (${JSON.stringify(activePalette)})`);
      assert.equal(activePalette.inPalette, true, `focus ends inside Command Palette, not pulled back to composer/anchor (${JSON.stringify(activePalette)})`);
      await page.keyboard.type("demo");
      assert.equal(await paletteInput.inputValue(), "demo", "typing lands in the asynchronously focused palette input");
      await page.keyboard.press("Escape");
      await paletteInput.waitFor({ state: "detached", timeout: 5000 });

      // 2. Item action moves focus to a newly mounted input in a post-commit effect/macrotask.
      await composer.click();
      await page.evaluate(() => {
        const target = document.createElement("input");
        target.id = "async-effect-input";
        target.style.cssText = "position:fixed;right:10px;bottom:10px;width:160px;z-index:20";
        document.body.appendChild(target);
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: () => {
              setTimeout(() => document.getElementById("async-effect-input")?.focus(), 0);
              return Promise.resolve();
            },
          },
        });
      });
      await msg.click({ button: "right" });
      await menu.waitFor({ timeout: 5000 });
      await menu.getByRole("menuitem", { name: "Copy Agent ID", exact: true }).click();
      await menu.waitFor({ state: "detached", timeout: 5000 });
      await page.waitForFunction(() => document.activeElement?.id === "async-effect-input", null, { timeout: 5000 });

      assert.equal(await page.evaluate(() => document.activeElement?.id), "async-effect-input", "focus stays on the async-effect target (not pulled back to composer/anchor)");
      await page.keyboard.type("ok");
      assert.equal(await page.locator("#async-effect-input").inputValue(), "ok", "typing lands in the async-effect input");

      assert.deepEqual(errs, []);
    });
    await step("context.close", () => context.close());
  });
});

test("idea-1339 m7: Crunch pill shows '· <Squad>' on Desk and Usage only, omits on Squad pages, and truncates long names with full title", { skip }, async (t) => {
  await withCrunchSession(t, async ({ baseUrl, step, openPage }) => {
    const longName = "Super Long Squad Name That Would Blow Out The Topbar Layout";
    const exampleReg = JSON.parse(readFileSync(path.join(REPO_ROOT, "teams.example.json"), "utf8"));
    const vs = exampleReg.teams.find((tm) => tm.id === "vibesquad");
    vs.vibeMode = true;
    vs.lanes.find((l) => l.id === "plugins").crunch = false;
    const reg = { ...exampleReg, revision: "m7-1" };

    const runWithReg = async (label, fixture, viewport = { width: 1920, height: 1080 }) => {
      const routeTeams = async (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(fixture) });
      const { context, page } = await openPage({
        label,
        contextOptions: { viewport },
        initScript: `try{ localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); }catch{}`,
        routes: false,
        routeHandlers: [
          ["**/api/teams", routeTeams],
          ["**/__vibesquad/teams", routeTeams],
        ],
        url: null,
        defaultTimeout: STEP_MS,
      });
      const errs = [];
      page.on("pageerror", (e) => errs.push(String(e)));
      return { context, page, errs };
    };

    // 1. Desk & Usage show "· <Squad>" (preserving override suffix); Squad Overview & Chat omit it.
    {
      const { context, page, errs } = await runWithReg("m7-surfaces", reg);
      await step("m7-surfaces: Desk, Usage, Squad Overview and Chat crunch pill text", async () => {
        await page.goto(`${baseUrl}/?demo=&view=decisions`, { waitUntil: "domcontentloaded", timeout: STEP_MS });
        await page.waitForSelector('[data-testid="boring-decisions-view"]', { timeout: 20000 });
        await page.waitForSelector('[data-testid="crunch-toggle-squad"]', { timeout: 20000 });

        const pill = page.locator('[data-testid="crunch-toggle"]');
        const deskText = (await pill.textContent() ?? "").trim();
        const squadName = (await page.locator('[data-testid="crunch-toggle-squad"]').textContent() ?? "").trim();
        assert.ok(squadName.length > 0, `Desk pill names the Squad (got "${deskText}")`);
        assert.ok(deskText.endsWith(`· ${squadName}`), `Desk pill ends with '· <Squad>' (got "${deskText}")`);
        const deskBox = await pill.boundingBox();
        assert.ok(deskBox && deskBox.height <= 32, `Desk pill stays single-line (height=${deskBox?.height})`);
        assert.match(await pill.getAttribute("title"), new RegExp(`· ${squadName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:`));
        assert.match(await pill.getAttribute("aria-label"), new RegExp(`· ${squadName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));

        // Switch to Usage page: still shows "· <Squad>".
        await page.locator('[data-testid="boring-usage-btn"]').click();
        await page.waitForSelector('[data-testid="boring-usage-view"]', { timeout: 10000 });
        const usageText = (await pill.textContent() ?? "").trim();
        assert.equal(await page.locator('[data-testid="crunch-toggle-squad"]').count(), 1, "Usage page keeps Squad span");
        assert.ok(usageText.endsWith(`· ${squadName}`), `Usage pill ends with '· <Squad>' (got "${usageText}")`);

        // Navigate to Squad Overview (?team=vibesquad): omits "· <Squad>", keeps override suffix + tooltip/aria.
        await page.goto(`${baseUrl}/?demo=&team=vibesquad`, { waitUntil: "domcontentloaded", timeout: STEP_MS });
        await page.waitForSelector('[data-testid="boring-project-view"]', { timeout: 20000 });
        await page.waitForSelector('[data-testid="boring-lane-crunch-ov-plugins"]', { timeout: 20000 });
        const projText = (await pill.textContent() ?? "").trim();
        assert.equal(await page.locator('[data-testid="crunch-toggle-squad"]').count(), 0, "Squad Overview omits Squad span");
        assert.equal(projText, "Crunch all lanes on (1 lane overrides)", `Squad Overview keeps state + override suffix without Squad (got "${projText}")`);
        assert.match(await pill.getAttribute("title"), /· VibeSquad:/);
        assert.equal(await pill.getAttribute("aria-label"), "Crunch all lanes on (1 lane overrides) · VibeSquad");

        // Navigate to Squad Chat (?agent=demo-impl-1): omits "· <Squad>".
        await page.goto(`${baseUrl}/?demo=&agent=demo-impl-1`, { waitUntil: "domcontentloaded", timeout: STEP_MS });
        await page.locator('[data-testid="boring-agent-header"]').waitFor({ timeout: 20000 });
        await page.locator('[data-testid="crunch-toggle"][aria-label*="Crunch all lanes on"]').waitFor({ timeout: 20000 });
        const chatText = (await pill.textContent() ?? "").trim();
        assert.equal(await page.locator('[data-testid="crunch-toggle-squad"]').count(), 0, "Squad chat omits Squad span");
        assert.ok(!chatText.includes("· "), `Squad chat omits '· <Squad>' (got "${chatText}")`);

        assert.deepEqual(errs, []);
      });
      await step("m7-surfaces: context.close", () => context.close());
    }

    // 2. Long Squad name on Decision Desk at 1280x720: truncates with ellipsis, full name in title, no topbar/page overflow.
    {
      const longReg = JSON.parse(JSON.stringify(reg));
      for (const tm of longReg.teams) tm.name = longName;
      const { context, page, errs } = await runWithReg("m7-long-name", longReg, { width: 1280, height: 720 });
      await step("m7-long-name: verify ellipsis truncation without overflow", async () => {
        await page.goto(`${baseUrl}/?demo=&view=decisions`, { waitUntil: "domcontentloaded", timeout: STEP_MS });
        await page.waitForSelector('[data-testid="crunch-toggle-squad"]', { timeout: 20000 });
        const metrics = await page.evaluate(() => {
          const btn = document.querySelector('[data-testid="crunch-toggle"]');
          const sq = document.querySelector('[data-testid="crunch-toggle-squad"]');
          const bar = document.querySelector('[data-testid="boring-topbar"]');
          const cs = getComputedStyle(sq);
          return {
            title: btn.getAttribute("title") ?? "",
            aria: btn.getAttribute("aria-label") ?? "",
            sqText: sq.textContent ?? "",
            sqSW: sq.scrollWidth,
            sqCW: sq.clientWidth,
            textOverflow: cs.textOverflow,
            overflow: cs.overflow,
            barSW: bar.scrollWidth,
            barCW: bar.clientWidth,
            docSW: document.documentElement.scrollWidth,
            docCW: document.documentElement.clientWidth,
          };
        });
        assert.equal(metrics.sqText, longName);
        assert.ok(metrics.sqSW > metrics.sqCW, `long Squad name truncates (scrollWidth ${metrics.sqSW} > clientWidth ${metrics.sqCW})`);
        assert.equal(metrics.textOverflow, "ellipsis");
        assert.equal(metrics.overflow, "hidden");
        assert.ok(metrics.title.includes(longName), "full Squad name in title");
        assert.ok(metrics.aria.includes(longName), "full Squad name in aria-label");
        assert.ok(metrics.barSW <= metrics.barCW, `topbar does not overflow (${metrics.barSW} <= ${metrics.barCW})`);
        assert.ok(metrics.docSW <= metrics.docCW, `document does not overflow (${metrics.docSW} <= ${metrics.docCW})`);
        assert.deepEqual(errs, []);
      });
      await step("m7-long-name: context.close", () => context.close());
    }
  });
});
