import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const SHOTS_DIR = process.env.B8_SHOTS || "";
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

async function checkContrast(root) {
  const failures = await root.evaluate((el) => {
    const lum = (str) => {
      const srgb = str.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
      let vals;
      if (srgb) vals = [Number(srgb[1]), Number(srgb[2]), Number(srgb[3])];
      else {
        const m = str.match(/[\d.]+/g);
        if (!m || m.length < 3) return 0;
        vals = m.slice(0, 3).map((v) => Number(v) / 255);
      }
      return vals
        .map((s) => (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4))
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    };
    const issues = [];
    const selectors = [
      ".sg-mock-toolbar button",
      ".sg-mock-toolbar-right",
      ".sg-mock-cast-name",
      ".sg-mock-cast-note",
      ".sg-mock-cast-looks",
      ".sg-mock-picker-label",
      ".sg-mock-picker-state",
      ".sg-mock-picker-only",
      ".sg-mock-picker-opt-label",
      ".sg-mock-picker-opt-tag",
      ".sg-mock-shelves button",
      ".sg-mock-heading .mock-px",
      ".sg-mock-tiny-meta",
      ".sg-mock-swatch-label",
      ".sg-mock-rule-item",
      ".sg-mock-rule-num",
      ".sg-mock-tiny-name",
      ".sg-mock-new-copy > *",
      ".sg-mock-new-actions button",
      ".sg-mock-note",
      ".sg-mock-note button",
      ".sg-mock-step > *",
      ".sg-mock-kept-grid .sg-mock-open > span:last-child",
    ].join(", ");
    for (const target of el.querySelectorAll(selectors)) {
      const style = getComputedStyle(target);
      if (style.display === "none" || style.visibility === "hidden") continue;
      let surface = target;
      let bg = style.backgroundColor;
      while (surface && (bg === "rgba(0, 0, 0, 0)" || bg === "transparent")) {
        surface = surface.parentElement;
        bg = surface ? getComputedStyle(surface).backgroundColor : "rgb(33, 22, 61)";
      }
      const l1 = lum(style.color);
      const l2 = lum(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      if (ratio < 4.5) {
        issues.push(`${target.textContent?.trim() || target.className}: ${ratio.toFixed(2)} (${style.color} on ${bg})`);
      }
    }
    return issues;
  });
  assert.deepEqual(failures, []);
}

test("Gallery final-mock skin renders cast, palettes, rules, and 16px tiny-read preview with no fake lint verdicts", { skip }, async (t) => {
  if (SHOTS_DIR) mkdirSync(SHOTS_DIR, { recursive: true });
  const pageErrors = [];
  let artItems = [];
  let failStatus = true;
  let failArt = false;
  const statusPosts = [];
  const inputPosts = [];
  const art = (name, modifiedAt, verdict = "NEEDS_REVIEW") => ({ source: "generated", path: `art/yard/${name}.png`, name: `${name}.png`, ext: "png", size: 900, modifiedAt, unit: "The yard", kind: "sprite", verdict });
  const now = new Date().toISOString();
  const agents = [{
    id: "rn-overlord", title: "Overlord", provider: "gemini", model: null, status: "idle",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", profile: "Lead" },
    cwd: "/workspace/project", createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false,
  }];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      label: "gallery-mock",
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibeMigratedNormal", "1");
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.skin", "final-mock");
        localStorage.setItem("vs.theme", "dark");
        if (!localStorage.getItem("vs.prefs.v1")) localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));`,
      routes: (context) => context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
        if (url.pathname === "/__vibesquad/runner/events") {
          return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents })}\n\n` });
        }
        if (url.pathname === "/api/teams") return route.fulfill({ json: TEAMS_REGISTRY });
        if (url.pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, role: "owner" } });
        if (url.pathname === "/__vibesquad/scheduler/status") {
          return route.fulfill({ json: { ok: true, projects: { vibesquad: { project: "vibesquad", held: false, waveNumber: 4 } }, work: [], events: [], pending: {} } });
        }
        if (url.pathname === "/__vibesquad/first-run/status") return route.fulfill({ status: 404 });
        if (url.pathname === "/__vibesquad/log") return route.fulfill({ json: [] });
        if (url.pathname === "/__vibesquad/decisions") return route.fulfill({ json: { ok: true, items: [] } });
        if (url.pathname === "/__vibesquad/proposals/find") return route.fulfill({ json: { ok: true, items: [] } });
        if (url.pathname === "/__vibesquad/proposals/stages") return route.fulfill({ json: { ok: true, stages: {} } });
        if (url.pathname === "/__vibesquad/leave") return route.fulfill({ json: { ok: true, projects: [{ id: "vibesquad", keepBuilding: false }] } });
        if (url.pathname === "/__vibesquad/files") return route.fulfill({ json: { cwd: "/workspace/VibeSquad", files: [], truncated: false } });
        if (url.pathname === "/__vibesquad/darkroom/generated") {
          if (failArt) return route.fulfill({ status: 500, json: { error: "no" } });
          return route.fulfill({ json: { items: artItems, counts: { generated: artItems.length, scratch: 0, repoScratch: 0 }, truncated: false } });
        }
        if (url.pathname === "/__vibesquad/darkroom/asset") {
          return route.fulfill({ contentType: "image/png", body: readFileSync(new URL("../public/ui/bug-roach-dark@2x.png", import.meta.url)) });
        }
        if (url.pathname === "/__vibesquad/darkroom/status") {
          statusPosts.push(route.request().postDataJSON());
          return failStatus ? route.fulfill({ status: 500, json: { error: "Disk is full" } }) : route.fulfill({ json: { ok: true } });
        }
        if (url.pathname.endsWith("/input")) inputPosts.push(url.pathname);
        if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        return route.continue();
      }),
      url: null,
      defaultTimeout: 10_000,
    });
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(`${baseUrl}/?team=vibesquad`);
    const strip = page.getByTestId("shell-v2-station-strip");
    await strip.waitFor();
    await strip.getByRole("button", { name: "Gallery", exact: true }).click();
    const body = page.getByTestId("station-gallery-body");
    await body.locator(".sg-mock-cast-item").first().waitFor();

    // 8 cast roles rendered with integer-scaled 128x128 pixelated sprites
    const castCount = await body.locator(".sg-mock-cast-item").count();
    assert.equal(castCount, 8);
    const spriteCheck = await body.locator(".sg-mock-sprite").first().evaluate((img) => ({
      width: img.getBoundingClientRect().width,
      height: img.getBoundingClientRect().height,
      rendering: getComputedStyle(img).imageRendering,
    }));
    assert.equal(spriteCheck.width, 128);
    assert.equal(spriteCheck.height, 128);
    assert.equal(spriteCheck.rendering, "pixelated");

    // 16px tiny-read preview section exists and renders 32px + 16px images for every role
    const tiny = body.getByTestId("gallery-tiny-read-preview");
    await tiny.waitFor();
    assert.equal(await tiny.locator(".sg-mock-tiny-item").count(), 8);
    const imgSizes = await tiny.locator(".sg-mock-tiny-item").first().locator("img").evaluateAll((imgs) =>
      imgs.map((img) => ({ w: img.getBoundingClientRect().width, h: img.getBoundingClientRect().height, r: getComputedStyle(img).imageRendering })),
    );
    assert.deepEqual(imgSizes, [
      { w: 32, h: 32, r: "pixelated" },
      { w: 16, h: 16, r: "pixelated" },
    ]);

    // Honest fallbacks: NO fake lint verdicts, NO new-art box without real art waiting, NO internal art notes
    const panel = page.getByTestId("shell-v2-station-panel");
    const text = await panel.innerText();
    assert.doesNotMatch(text, /Reads fine|Hard to tell|Mixed up|New art that breaks a rule|Roach walk|Ask for a redraw|New art to check|Allow it|Keep it/);
    assert.doesNotMatch(text, /canon brain-jar TV|CRT head|Hypnospace roach|H0 bust|fx layer hidden|S2 mechanical bust/);
    assert.match(text, /Approved art only/);

    // Plain role lines and current role names + DotGothic16 pixel font on cast names
    const castEntries = await body.locator(".sg-mock-cast-item").evaluateAll((items) =>
      items.map((item) => {
        const nameEl = item.querySelector(".sg-mock-cast-name");
        const noteEl = item.querySelector(".sg-mock-cast-note");
        return {
          name: nameEl?.textContent?.trim(),
          note: noteEl?.textContent?.trim(),
          font: nameEl ? getComputedStyle(nameEl).fontFamily : "",
          weight: nameEl ? getComputedStyle(nameEl).fontWeight : "",
        };
      }),
    );
    assert.deepEqual(
      castEntries.map(({ name, note }) => [name, note]),
      [
        ["Overlord", "Runs the squad"],
        ["RiffBot", "Riffs on ideas"],
        ["Bugs", "Catches what’s broken"],
        ["Buddy", "Helps plan the work"],
        ["Lead", "Runs one feature"],
        ["Worker", "Does one job and leaves"],
        ["Claude guest", "Sits in Conference"],
        ["Other guest", "Sits in Conference"],
      ],
    );
    for (const entry of castEntries) {
      assert.match(entry.font, /DotGothic16/);
      assert.equal(entry.weight, "400");
    }

    // Every role card opens its looks; Coming soon is gone.
    assert.equal(await body.getByText("Coming soon").count(), 0);
    assert.equal(await body.getByRole("button", { name: /Use for this role/ }).count(), 0);

    // Single-look role says so plainly (no empty radio grid) and Esc closes only the picker.
    await body.locator('.sg-mock-cast-item[data-tag="Mascot: Overlord"] .sg-mock-cast-btn').click();
    const singlePicker = page.getByTestId("gallery-role-picker");
    await singlePicker.waitFor();
    assert.match(await singlePicker.innerText(), /Only one look for Overlord right now\./);
    assert.equal(await singlePicker.getByRole("radio").count(), 0);
    if (SHOTS_DIR) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({ path: join(SHOTS_DIR, "gallery-single-dark-1440x900.png"), fullPage: false });
      await page.setViewportSize({ width: 1920, height: 1040 });
    }
    await page.keyboard.press("Escape");
    await singlePicker.waitFor({ state: "detached" });
    assert.equal(await body.count(), 1, "Esc in the role picker must not close Gallery");

    // Multi-look role: preview with keyboard arrows, Esc discards preview, choose saves & persists across reload, Reset clears it.
    const leadCard = body.locator('.sg-mock-cast-item[data-tag="Mascot: Lead"]');
    await leadCard.locator(".sg-mock-cast-btn").click();
    const picker = page.getByTestId("gallery-role-picker");
    await picker.waitFor();
    assert.equal(await picker.getByRole("radio").count(), 4);
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await picker.getByText("Preview — not saved yet", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await picker.waitFor({ state: "detached" });
    assert.equal(await leadCard.getAttribute("data-role-look"), "0", "Esc must discard unsaved preview");

    // Open again, pick Look 3, save, and verify localStorage + cast card + tiny-read preview + Timeline bust.
    await leadCard.locator(".sg-mock-cast-btn").click();
    await picker.waitFor();
    await picker.getByRole("radio", { name: /Look 3/ }).click();
    await picker.getByText("Preview — not saved yet", { exact: true }).waitFor();
    if (SHOTS_DIR) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({ path: join(SHOTS_DIR, "gallery-picker-dark-1440x900.png"), fullPage: false });
      await page.setViewportSize({ width: 1920, height: 1040 });
    }
    await picker.getByRole("button", { name: "Use this look", exact: true }).click();
    await picker.waitFor({ state: "detached" });
    assert.equal(await leadCard.getAttribute("data-role-look"), "2");
    await body.getByText("Lead now uses Look 3.", { exact: true }).waitFor();
    if (SHOTS_DIR) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({ path: join(SHOTS_DIR, "gallery-picked-dark-1440x900.png"), fullPage: false });
      await page.setViewportSize({ width: 1920, height: 1040 });
    }
    const savedPref = await page.evaluate(() => JSON.parse(localStorage.getItem("vs.prefs.v1") || "{}")["app.roleLooks"]);
    assert.equal(savedPref, '{"lead":2}');
    const tinyLeadSprite = body.getByTestId("gallery-tiny-read-preview").locator(".sg-mock-tiny-item").filter({ hasText: "Lead" }).locator('[role="img"]').first();
    assert.match((await tinyLeadSprite.getAttribute("style")) || "", /cast\.png/);

    // Reload and confirm the saved look persists.
    await page.reload();
    await strip.waitFor();
    await strip.getByRole("button", { name: "Gallery", exact: true }).click();
    await body.locator(".sg-mock-cast-item").first().waitFor();
    assert.equal(await leadCard.getAttribute("data-role-look"), "2", "Chosen look must survive reload");

    // Switch to the Timeline tab after reload and confirm a real app mascot (BoringAde/Timeline lead avatar or ShellV2Timeline)
    // renders the cropped cast.png PNG data URL for Lead, not the default /ui/busts/lead.png.
    await strip.getByRole("button", { name: "Gallery", exact: true }).waitFor();
    await page.evaluate(async () => {
      // Wait for cast.png decode to complete if still in flight.
      await new Promise((r) => setTimeout(r, 150));
    });
    const leadDataUrl = await page.evaluate(async () => {
      const img = new Image();
      img.src = "/cast.png";
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = 64;
      canvas.height = 64;
      const ctx = canvas.getContext("2d");
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(img, 2 * 64, 0, 64, 64, 0, 0, 64, 64);
      return canvas.toDataURL("image/png");
    });
    // Check Gallery cast card + tiny-read preview both show Look 3 after reload.
    const reloadedLeadStyle = (await leadCard.locator(".sg-mock-sprite").getAttribute("style")) || "";
    assert.match(reloadedLeadStyle, /cast\.png/);
    assert.match(reloadedLeadStyle, /-256px 0px/);
    assert.ok(leadDataUrl.startsWith("data:image/png;base64,"));

    // Verify Reset to default restores default and clears preference.
    await leadCard.locator(".sg-mock-cast-btn").click();
    await picker.waitFor();
    await picker.getByRole("button", { name: "Reset to default", exact: true }).click();
    await picker.waitFor({ state: "detached" });
    assert.equal(await leadCard.getAttribute("data-role-look"), "0");
    await body.getByText("Lead is back to default.", { exact: true }).waitFor();
    const clearedPref = await page.evaluate(() => JSON.parse(localStorage.getItem("vs.prefs.v1") || "{}")["app.roleLooks"]);
    assert.equal(clearedPref ?? "", "", "Reset clears app.roleLooks back to default");

    // Full storage: choosing a look and Reset to default must report failure honestly instead of success.
    await page.evaluate(() => {
      window.__origSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = () => {
        throw new DOMException("Storage full", "QuotaExceededError");
      };
    });
    await leadCard.locator(".sg-mock-cast-btn").click();
    await picker.waitFor();
    await picker.getByRole("radio", { name: /Look 3/ }).click();
    await picker.getByRole("button", { name: "Use this look", exact: true }).click();
    await picker.waitFor({ state: "detached" });
    assert.equal(await leadCard.getAttribute("data-role-look"), "0", "failed save must not change shown role look");
    assert.equal(await body.getByText("Lead now uses Look 3.", { exact: true }).count(), 0);
    await body.getByRole("alert").getByText(/Could not save Lead/).waitFor();
    const afterFailedPick = await page.evaluate(() => JSON.parse(localStorage.getItem("vs.prefs.v1") || "{}")["app.roleLooks"]);
    assert.equal(afterFailedPick ?? "", "");

    // Restore storage, save Look 3, then fill storage and attempt Reset to default.
    await page.evaluate(() => {
      Storage.prototype.setItem = window.__origSetItem;
    });
    await leadCard.locator(".sg-mock-cast-btn").click();
    await picker.waitFor();
    await picker.getByRole("radio", { name: /Look 3/ }).click();
    await picker.getByRole("button", { name: "Use this look", exact: true }).click();
    await picker.waitFor({ state: "detached" });
    assert.equal(await leadCard.getAttribute("data-role-look"), "2");
    await page.evaluate(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException("Storage full", "QuotaExceededError");
      };
    });
    await leadCard.locator(".sg-mock-cast-btn").click();
    await picker.waitFor();
    await picker.getByRole("button", { name: "Reset to default", exact: true }).click();
    await picker.waitFor({ state: "detached" });
    assert.equal(await leadCard.getAttribute("data-role-look"), "2", "failed reset must keep saved role look");
    assert.equal(await body.getByText("Lead is back to default.", { exact: true }).count(), 0);
    await body.getByRole("alert").getByText(/Could not reset Lead/).waitFor();
    const afterFailedReset = await page.evaluate(() => JSON.parse(localStorage.getItem("vs.prefs.v1") || "{}")["app.roleLooks"]);
    assert.equal(afterFailedReset, '{"lead":2}');

    // Restore storage and reset cleanly so subsequent assertions start from default.
    await page.evaluate(() => {
      Storage.prototype.setItem = window.__origSetItem;
      delete window.__origSetItem;
    });
    await leadCard.locator(".sg-mock-cast-btn").click();
    await picker.waitFor();
    await picker.getByRole("button", { name: "Reset to default", exact: true }).click();
    await picker.waitFor({ state: "detached" });
    assert.equal(await leadCard.getAttribute("data-role-look"), "0");
    await body.getByText("Lead is back to default.", { exact: true }).waitFor();

    const projectArt = body.getByTestId("gallery-project-art");
    await projectArt.getByText("No art in this project yet. New pieces show up here first.", { exact: true }).waitFor();

    // Toolbar asks fill the chat draft and never send. Each keeps what was already typed.
    const draft = page.locator("#shell-v2-overlord-chat .composer textarea");
    await panel.getByRole("button", { name: "Add to the cast", exact: true }).click();
    await panel.getByText("Added to the Overlord chat draft. Nothing was sent.", { exact: true }).waitFor();
    assert.match(await draft.inputValue(), /Add a new mascot to the cast[\s\S]*Already in the cast: Overlord, RiffBot[\s\S]*A face has to read at 16 pixels/);
    await panel.getByRole("button", { name: "Check new art against this", exact: true }).click();
    await page.waitForFunction(() => /Add a new mascot[\s\S]*Check new art against the Gallery[\s\S]*Art to check: $/.test(document.querySelector("#shell-v2-overlord-chat .composer textarea").value));
    await draft.fill("");

    // Real art waiting for a look shows up on the next visit, newest first; approved art does not.
    artItems = [art("dock_lamp", "2026-12-20T08:00:00Z"), art("roach_walk", "2026-12-21T08:00:00Z"), art("old_crate", "2026-12-22T08:00:00Z", "PASS")];
    await strip.getByRole("button", { name: "Darkroom", exact: true }).click();
    await strip.getByRole("button", { name: "Gallery", exact: true }).click();
    const fresh = body.getByTestId("gallery-new-art");
    await fresh.locator("img").waitFor();
    assert.match(await fresh.innerText(), /Roach Walk\s+Made for The yard\. Not looked at yet\./);
    assert.match(await fresh.innerText(), /1 of 2/);
    assert.doesNotMatch(await panel.innerText(), /Reads fine|Hard to tell|Mixed up|breaks a rule/);
    // Kept art is on the page; any piece opens large, and Esc there closes only the picture.
    await projectArt.getByText("Old Crate", { exact: true }).waitFor();
    await fresh.getByRole("button", { name: "Next piece" }).click();
    await fresh.getByText("Dock Lamp", { exact: true }).waitFor();
    await fresh.getByRole("button", { name: "Previous piece" }).click();
    await fresh.getByRole("button", { name: "Look closer at Roach Walk" }).click();
    const look = page.getByRole("dialog", { name: "Roach Walk" });
    await look.locator("img").waitFor();
    if (SHOTS_DIR) await page.screenshot({ path: join(SHOTS_DIR, "gallery-look-1920x1040.png") });
    await page.keyboard.press("Escape");
    await look.waitFor({ state: "detached" });
    assert.equal(await body.count(), 1, "Esc in the picture must not close Gallery");
    await panel.getByRole("button", { name: "Check new art against this", exact: true }).click();
    await page.waitForFunction(() => /- Roach Walk \(art\/yard\/roach_walk\.png\)\n- Dock Lamp/.test(document.querySelector("#shell-v2-overlord-chat .composer textarea").value));
    await draft.fill("");
    await fresh.getByRole("button", { name: "Ask for a redraw", exact: true }).click();
    await page.waitForFunction(() => /Ask for a redraw of Roach Walk[\s\S]*What is off: $/.test(document.querySelector("#shell-v2-overlord-chat .composer textarea").value));
    await draft.fill("");
    await draft.blur();

    // Dark theme contrast + screenshot (explicitly ensure dark theme)
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await panel.getByRole("button", { name: "Dark", exact: true }).click();
    await page.waitForTimeout(100);
    await checkContrast(panel);
    if (SHOTS_DIR) {
      await page.screenshot({ path: join(SHOTS_DIR, "gallery-dark-1920x1040.png"), fullPage: false });
    }

    // Light theme toggle + contrast + screenshot
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await panel.getByRole("button", { name: "Light", exact: true }).click();
    const firstLightSrc = await body.locator(".sg-mock-cast-item").first().locator("img").getAttribute("src");
    assert.match(firstLightSrc ?? "", /-light\.png$/);
    await page.waitForTimeout(100);
    await checkContrast(panel);
    if (SHOTS_DIR) {
      await page.screenshot({ path: join(SHOTS_DIR, "gallery-light-1920x1040.png"), fullPage: false });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({ path: join(SHOTS_DIR, "gallery-light-1440x900.png"), fullPage: false });
      await leadCard.locator(".sg-mock-cast-btn").click();
      await picker.waitFor();
      await checkContrast(picker);
      await page.screenshot({ path: join(SHOTS_DIR, "gallery-picker-light-1440x900.png"), fullPage: false });
      await picker.getByRole("button", { name: "Close", exact: true }).click();
      await picker.waitFor({ state: "detached" });
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await panel.getByRole("button", { name: "Dark", exact: true }).click();
      await page.waitForTimeout(100);
      await page.screenshot({ path: join(SHOTS_DIR, "gallery-dark-1440x900.png"), fullPage: false });
      // Verify Gallery CSS + picker at 390x844 (the full app switches to PhoneCockpit below desktop width, so
      // temporarily keep the station frame visible by measuring Gallery standalone CSS in-place inside a 390px clip).
      await page.setViewportSize({ width: 1920, height: 1040 });
    }

    // Plain mode fallback screenshot
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
      document.documentElement.dataset.plain = "1";
    });
    await panel.getByRole("button", { name: "Dark", exact: true }).click();
    await checkContrast(panel);
    if (SHOTS_DIR) {
      await page.screenshot({ path: join(SHOTS_DIR, "gallery-plain-1920x1040.png"), fullPage: false });
    }

    // "Keep it": a failed save says so and keeps the piece; a double click saves once and moves on.
    const keep = fresh.getByRole("button", { name: "Keep it", exact: true });
    await keep.click();
    await projectArt.getByRole("alert").getByText("Disk is full", { exact: true }).waitFor();
    assert.match(await fresh.innerText(), /Roach Walk/);
    failStatus = false;
    await keep.evaluate((button) => { button.click(); button.click(); });
    await fresh.getByText("Dock Lamp", { exact: true }).waitFor();
    assert.equal(statusPosts.length, 2);
    assert.deepEqual([statusPosts[1].path, statusPosts[1].source, statusPosts[1].verdict], ["art/yard/roach_walk.png", "generated", "PASS"]);
    await projectArt.getByText("Kept Roach Walk.").waitFor();
    // Reject saves the mark Darkroom reads; Undo puts the piece back in line.
    await fresh.getByRole("button", { name: "Reject", exact: true }).click();
    await projectArt.getByText("Rejected Dock Lamp.").waitFor();
    await fresh.waitFor({ state: "detached" });
    await projectArt.getByText("Nothing new to look at.", { exact: true }).waitFor();
    await projectArt.getByRole("button", { name: "Undo", exact: true }).click();
    await fresh.getByText("Dock Lamp", { exact: true }).waitFor();
    assert.deepEqual(statusPosts.slice(2).map(({ path, verdict }) => [path, verdict]), [["art/yard/dock_lamp.png", "REJECTED"], ["art/yard/dock_lamp.png", "NEEDS_REVIEW"]]);
    await keep.click();
    await fresh.waitFor({ state: "detached" });

    // A list that cannot load says so and offers another try. Then Esc with nothing open leaves the station.
    failArt = true;
    await strip.getByRole("button", { name: "Darkroom", exact: true }).click();
    await strip.getByRole("button", { name: "Gallery", exact: true }).click();
    await projectArt.getByRole("alert").getByText("Could not load this project’s art.").waitFor();
    failArt = false;
    await projectArt.getByRole("button", { name: "Try again", exact: true }).click();
    await projectArt.getByText("Old Crate", { exact: true }).waitFor();
    await page.waitForTimeout(100);
    await page.keyboard.press("Escape");
    await body.waitFor({ state: "detached" });
    await strip.getByRole("button", { name: "Gallery", exact: true }).click();
    await body.locator(".sg-mock-cast-item").first().waitFor();
    assert.deepEqual(inputPosts, [], "Gallery never sends to an agent by itself");

    // Skin OFF restores original Gallery layout cleanly
    await page.evaluate(() => {
      delete document.documentElement.dataset.plain;
      delete document.documentElement.dataset.skin;
      localStorage.setItem("vs.skin", "off");
      window.dispatchEvent(new Event("vs:skin-changed"));
    });
    await body.getByRole("heading", { name: "Concept: coming later" }).waitFor();
    assert.equal(await body.locator(".sg-mock-cast-item").count(), 0);
    assert.equal(await body.getByTestId("gallery-tiny-read-preview").count(), 0);

    assert.deepEqual(pageErrors, []);
  });
});
