import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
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
      ".sg-mock-default-btn",
      ".sg-mock-heading .mock-px",
      ".sg-mock-tiny-meta",
      ".sg-mock-swatch-label",
      ".sg-mock-rule-item",
      ".sg-mock-rule-num",
      ".sg-mock-tiny-name",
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
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));`,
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

    // Honest fallbacks: NO fake lint verdicts, NO rule-violation box, NO unbacked toolbar buttons, NO internal art notes
    const panel = page.getByTestId("shell-v2-station-panel");
    const text = await panel.innerText();
    assert.doesNotMatch(text, /Reads fine|Hard to tell|Mixed up|New art that breaks a rule|Roach walk|Ask for a redraw|Allow it|Add to the cast|Check new art against this/);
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
        ["Bugs", "Catches what's broken"],
        ["Buddy", "Helps plan the lane"],
        ["Lead", "Runs a feature lane"],
        ["Worker", "Does one job and leaves"],
        ["Claude guest", "Sits in Conference"],
        ["Other guest", "Sits in Conference"],
      ],
    );
    for (const entry of castEntries) {
      assert.match(entry.font, /DotGothic16/);
      assert.equal(entry.weight, "400");
    }

    // Verify local role default toggle still works
    const firstDefaultBtn = body.locator(".sg-mock-cast-item").first().locator(".sg-mock-default-btn");
    assert.equal(await firstDefaultBtn.getAttribute("aria-pressed"), "false");
    await firstDefaultBtn.click();
    assert.equal(await firstDefaultBtn.getAttribute("aria-pressed"), "true");
    assert.equal(await firstDefaultBtn.textContent(), "Default (local)");
    await firstDefaultBtn.click();
    assert.equal(await firstDefaultBtn.getAttribute("aria-pressed"), "false");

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

    // Skin OFF restores original Gallery layout cleanly
    await page.evaluate(() => {
      delete document.documentElement.dataset.plain;
      delete document.documentElement.dataset.skin;
      localStorage.removeItem("vs.skin");
      window.dispatchEvent(new Event("vs:skin-changed"));
    });
    await body.getByRole("heading", { name: "Concept: coming later" }).waitFor();
    assert.equal(await body.locator(".sg-mock-cast-item").count(), 0);
    assert.equal(await body.getByTestId("gallery-tiny-read-preview").count(), 0);

    assert.deepEqual(pageErrors, []);
  });
});
