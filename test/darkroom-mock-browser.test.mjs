import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PNG } from "pngjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const shotsDir = process.env.VS_TEST_DARKROOM_MOCK_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "hub-mock-darkroom");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const project = {
  id: "vibesquad",
  name: "VibeSquad",
  color: "#9b72e8",
  paths: ["VibeSquad"],
  lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] }],
};

const TEAMS_REGISTRY = { teams: [project], revision: "darkroom-mock" };

function makeSpritePng(width, height, fillRgba, accentRgba) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (width * y + x) << 2;
      const border = x < 3 || y < 3 || x >= width - 3 || y >= height - 3;
      const band = y > height * 0.25 && y < height * 0.55 && x > width * 0.2 && x < width * 0.8;
      const c = border ? [7, 4, 15, 255] : band ? accentRgba : fillRgba;
      png.data[i] = c[0];
      png.data[i + 1] = c[1];
      png.data[i + 2] = c[2];
      png.data[i + 3] = c[3];
    }
  }
  return PNG.sync.write(png);
}

function parseRgb(str) {
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(str);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function luminance([r, g, b]) {
  const c = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

function contrastRatio(fg, bg) {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const fixtures = {
  items: [
    // Unit: Alpha — Cast (people)
    { source: "generated", path: "art/alpha/guide_clerk.png", name: "guide_clerk.png", ext: "png", size: 4200, modifiedAt: "2026-12-20T12:00:00Z", unit: "Alpha", kind: "cast", verdict: "PASS", palette: "#33255c #9b72e8 #4fd6cf #ff68a8 #ffc46c #d9cde9", anchorRef: "art/alpha/guide_clerk.png", color: [[155, 114, 232, 255], [79, 214, 207, 255]], sizePx: [64, 96] },
    { source: "generated", path: "art/alpha/dock_runner.png", name: "dock_runner.png", ext: "png", size: 3900, modifiedAt: "2026-12-20T11:00:00Z", unit: "Alpha", kind: "cast", verdict: "PASS", color: [[79, 214, 207, 255], [255, 196, 108, 255]], sizePx: [64, 96] },
    { source: "generated", path: "art/alpha/deck_watch.png", name: "deck_watch.png", ext: "png", size: 3700, modifiedAt: "2026-12-20T10:00:00Z", unit: "Alpha", kind: "cast", verdict: "PASS", color: [[255, 104, 168, 255], [247, 240, 255, 255]], sizePx: [64, 96] },
    { source: "generated", path: "art/alpha/radio_tech.png", name: "radio_tech.png", ext: "png", size: 4000, modifiedAt: "2026-12-20T09:00:00Z", unit: "Alpha", kind: "cast", verdict: "NEEDS_REVIEW", color: [[255, 196, 108, 255], [51, 37, 92, 255]], sizePx: [64, 96] },
    // Unit: Alpha — Buildings (2 takes on Signal Shed!)
    { source: "generated", path: "art/alpha/storage_bay.png", name: "storage_bay.png", ext: "png", size: 8100, modifiedAt: "2026-12-20T08:00:00Z", unit: "Alpha", kind: "building", verdict: "PASS", color: [[84, 66, 138, 255], [255, 196, 108, 255]], sizePx: [128, 96] },
    { source: "generated", path: "art/alpha/signal_shed_v1.png", name: "signal_shed_v1.png", ext: "png", size: 8200, modifiedAt: "2026-12-20T08:30:00Z", unit: "Alpha", kind: "building", verdict: "PASS", takeLabel: "Keeping", color: [[155, 114, 232, 255], [255, 104, 168, 255]], sizePx: [128, 112] },
    { source: "generated", path: "art/alpha/signal_shed_v2.png", name: "signal_shed_v2.png", ext: "png", size: 8400, modifiedAt: "2026-12-20T08:45:00Z", unit: "Alpha", kind: "building", verdict: "NEEDS_REVIEW", takeLabel: "Take 2", color: [[79, 214, 207, 255], [255, 196, 108, 255]], sizePx: [128, 112] },
    // Unit: Alpha — Props
    { source: "generated", path: "art/alpha/cargo_box.png", name: "cargo_box.png", ext: "png", size: 2200, modifiedAt: "2026-12-20T07:00:00Z", unit: "Alpha", kind: "prop", verdict: "PASS", color: [[121, 223, 168, 255], [51, 37, 92, 255]], sizePx: [64, 64] },
    { source: "generated", path: "art/alpha/winch_coil.png", name: "winch_coil.png", ext: "png", size: 2400, modifiedAt: "2026-12-20T06:00:00Z", unit: "Alpha", kind: "prop", verdict: "PASS", color: [[255, 196, 108, 255], [84, 66, 138, 255]], sizePx: [64, 64] },
    { source: "generated", path: "art/alpha/lamp_post.png", name: "lamp_post.png", ext: "png", size: 2300, modifiedAt: "2026-12-20T05:00:00Z", unit: "Alpha", kind: "prop", verdict: "PASS", color: [[79, 214, 207, 255], [247, 240, 255, 255]], sizePx: [48, 88] },
    // Unit: Beta — no anchor or palette (verifies honest fallback!)
    { source: "generated", path: "art/beta/gate_panel.png", name: "gate_panel.png", ext: "png", size: 3100, modifiedAt: "2026-12-19T12:00:00Z", unit: "Beta", kind: "ui", verdict: "NEEDS_REVIEW", color: [[155, 114, 232, 255], [217, 205, 233, 255]], sizePx: [96, 64] },
  ],
  slots: [
    { id: "slot-1", title: "Night Pilot", kind: "cast", unit: "Alpha", brief: "Pilot wearing reflective deck coat." },
    { id: "slot-2", title: "North Gate", kind: "building", unit: "Alpha", brief: "Steel harbor gate with amber beacon." },
    { id: "slot-3", title: "Signal Flag", kind: "prop", unit: "Alpha", brief: "Weathered pennant for pier rail." },
  ],
};

const pngByPath = new Map(
  fixtures.items.map((item) => [item.path, makeSpritePng(item.sizePx[0], item.sizePx[1], item.color[0], item.color[1])]),
);
const generatedPayload = fixtures.items.map(({ color: _c, sizePx: _s, ...item }) => item);

test("Darkroom final-mock layout, take compare, honest fallbacks, light/plain contrast, and skin-off regression", { skip }, async (t) => {
  mkdirSync(shotsDir, { recursive: true });
  const now = new Date().toISOString();
  const agents = [
    {
      id: "rn-lead", title: "Overlord", provider: "fixture", model: null, status: "idle",
      labels: { team: project.id, lane: project.id, role: "lead" },
      cwd: "/fixture/VibeSquad", createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false,
    },
  ];
  let generationPosts = 0;
  let generatedItems = generatedPayload;
  let acceptInput = false;
  let projectFiles = [];
  let refuseStatus = false;
  const statusPosts = [];
  const sentTexts = [];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const errors = [];
    const { page } = await openPage({
      label: "darkroom-mock",
      url: null,
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.skin", "final-mock");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));`,
      routes: (context) => context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/teams") return route.fulfill({ json: TEAMS_REGISTRY });
        if (url.pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, role: "owner" } });
        if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
        if (url.pathname === "/__vibesquad/runner/events") {
          return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents })}\n\n` });
        }
        if (url.pathname.endsWith("/input")) {
          generationPosts += 1;
          sentTexts.push({ path: url.pathname, body: route.request().postData() });
          if (acceptInput) return route.fulfill({ json: { ok: true } });
          return route.fulfill({ status: 500, json: { error: "Test must not trigger real generation" } });
        }
        if (url.pathname === "/__vibesquad/scheduler/status") {
          return route.fulfill({ json: { ok: true, projects: { vibesquad: { project: "vibesquad", held: false, waveNumber: 2 } }, work: [], events: [], pending: {} } });
        }
        if (url.pathname === "/__vibesquad/decisions") return route.fulfill({ json: { ok: true, items: [] } });
        if (url.pathname === "/__vibesquad/proposals/find") return route.fulfill({ json: { ok: true, items: [] } });
        if (url.pathname === "/__vibesquad/proposals/stages") return route.fulfill({ json: { ok: true, stages: {} } });
        if (url.pathname === "/__vibesquad/leave") return route.fulfill({ json: { ok: true, projects: [{ id: "vibesquad", keepBuilding: false }] } });
        if (url.pathname === "/__vibesquad/log") return route.fulfill({ json: [] });
        if (url.pathname === "/__vibesquad/first-run/status" || url.pathname.startsWith("/api/storybook/")) return route.fulfill({ status: 404 });
        if (url.pathname === "/__vibesquad/files") {
          return route.fulfill({ json: { cwd: "/fixture/VibeSquad", files: projectFiles, truncated: false } });
        }
        if (url.pathname === "/__vibesquad/darkroom/status") {
          if (refuseStatus) return route.fulfill({ status: 403, json: { ok: false, error: "owner-only" } });
          statusPosts.push(route.request().postDataJSON());
          return route.fulfill({ json: { ok: true } });
        }
        if (url.pathname === "/__vibesquad/darkroom/generated") {
          return route.fulfill({ json: { items: generatedItems, counts: { generated: generatedItems.length, scratch: 0, repoScratch: 0 }, truncated: false } });
        }
        if (url.pathname === "/__vibesquad/darkroom/asset") {
          const path = url.searchParams.get("path");
          const bytes = pngByPath.get(path);
          if (!bytes) return route.fulfill({ status: 404 });
          return route.fulfill({ contentType: "image/png", body: bytes });
        }
        if (url.pathname === "/__vibesquad/fs/read" && url.searchParams.get("path") === "art/darkroom-board.json") {
          return route.fulfill({ contentType: "application/json", body: JSON.stringify({ slots: fixtures.slots }) });
        }
        if (url.pathname === "/__vibesquad/fs/read") return route.fulfill({ status: 404, json: { error: "not found" } });
        if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
        if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        return route.continue();
      }),
      defaultTimeout: 15_000,
    });
    page.on("pageerror", (e) => errors.push(e.message));

    await page.goto(`${baseUrl}/?team=${project.id}`, { waitUntil: "domcontentloaded" });
    await page.locator("#station-tab-darkroom").click();
    await page.locator(".dr-mock-root").waitFor();

    // Wait for thumbnails in the board and aside to finish decoding.
    await page.waitForFunction(() => {
      const imgs = [...document.querySelectorAll(".dr-mock-tile-stage img, .dr-mock-take img")];
      return imgs.length >= 6 && imgs.every((img) => img.complete && img.naturalWidth > 0);
    });

    // Switch to unit Alpha so the style anchor & palette + multi-take building show cleanly.
    const places = page.getByRole("toolbar", { name: "Places" });
    await places.getByRole("button", { name: "Alpha", exact: true }).click();
    await page.locator(".dr-mock-tile", { hasText: "Signal Shed" }).waitFor();

    // Verify Darkroom shares the single frame window and merges Places + frame actions into one 34px subbar row.
    const stationPanel = page.getByTestId("shell-v2-station-panel");
    assert.equal(await stationPanel.locator(".mock-ramp").count(), 1, "Darkroom must render exactly one title bar");
    assert.equal((await page.getByTestId("shell-v2-station-ramp").innerText()).trim(), "Darkroom: Alpha");
    const subbar = page.getByTestId("shell-v2-station-subbar");
    assert.equal(await subbar.evaluate((el) => Math.round(el.getBoundingClientRect().height)), 34, "merged subbar stays 34px");
    assert.equal(await subbar.getByRole("toolbar", { name: "Places" }).count(), 1, "Places toolbar sits inside shared subbar");
    assert.equal(await subbar.getByRole("button", { name: "Pin a hit" }).isVisible(), true);
    assert.equal(await subbar.getByRole("button", { name: "Ask Overlord" }).isVisible(), true);
    assert.equal(await subbar.getByRole("button", { name: /Send to/ }).isVisible(), true);

    // Honest summary: no "being painted". Counts match Review pile's deduped list (Signal Shed has 2 takes). "Make the N missing" sends one brief to the live lead (idea-3607).
    const summaryText = await page.getByTestId("dr-mock-summary").textContent();
    assert.equal(summaryText, "10 made, 2 to review, 3 missing");
    assert.equal(await page.getByRole("button", { name: "Make the 3 missing", exact: true }).isEnabled(), true);
    for (const shelf of ["People", "Buildings", "Things"]) {
      await page.locator(".dr-mock-group-head h3").getByText(shelf, { exact: true }).waitFor();
    }
    assert.doesNotMatch(await page.locator(".dr-mock-root").textContent(), /being painted|The harbor|Harbor master|Lighthouse/i);

    // Select Signal Shed and verify side-by-side take compare (Keeping first, matching the mock).
    await page.locator(".dr-mock-tile", { hasText: "Signal Shed" }).click();
    const compare = page.getByRole("group", { name: "Compare takes" });
    assert.equal(await compare.getByRole("button").count(), 2);
    await compare.getByRole("button", { name: /Keeping/ }).waitFor();
    await compare.getByRole("button", { name: /Take 2/ }).waitFor();
    assert.match(await compare.getByRole("button").first().textContent(), /Keeping/);
    await page.mouse.move(0, 0);

    // Screenshot: dark 1920x1040
    await page.screenshot({ path: join(shotsDir, "darkroom-mock-dark-1920x1040.png"), fullPage: false });

    // Verify take switching updates highlight and aria-pressed.
    await compare.getByRole("button", { name: /Take 2/ }).click();
    assert.equal(await compare.getByRole("button", { name: /Take 2/ }).getAttribute("aria-pressed"), "true");
    assert.equal(await compare.getByRole("button", { name: /Keeping/ }).getAttribute("aria-pressed"), "false");

    // Verify recorded style anchor and palette swatches appear for Alpha.
    await page.getByText("Match to Guide Clerk", { exact: true }).waitFor();
    assert.equal(await page.locator(".dr-mock-palette .dr-mock-swatch").count(), 6);

    // Verify "Say what's off" opens Stage view and "← Board" returns.
    await page.getByRole("button", { name: "Say what’s off", exact: true }).click();
    await page.getByTestId("darkroom-stage").waitFor();
    await page.keyboard.press("Escape"); // Back to the board, not out of the Darkroom.
    await page.locator(".dr-mock-groups").waitFor();

    // Verify unit Beta shows honest style anchor fallback (no fake swatches/prose).
    await places.getByRole("button", { name: "Beta", exact: true }).click();
    await page.getByText(/^No look saved yet\./).waitFor();
    assert.equal(await page.locator(".dr-mock-palette").count(), 0);
    await places.getByRole("button", { name: "Alpha", exact: true }).click();
    await page.locator(".dr-mock-tile", { hasText: "Signal Shed" }).click();

    // A missing piece shows its brief. With no painter around, the lead takes the request.
    await page.locator(".dr-mock-tile-missing", { hasText: "Night Pilot" }).click();
    await page.getByText("Pilot wearing reflective deck coat.", { exact: true }).waitFor();
    assert.equal(await page.locator(".dr-mock-aside").getByRole("button", { name: "Make it", exact: true }).isEnabled(), true);

    // Select Signal Shed again before lineup / theme shots.
    await page.locator(".dr-mock-tile", { hasText: "Signal Shed" }).click();

    // Verify "Do they match?" lineup view + Shapes only toggle.
    await page.getByRole("button", { name: "Do they match?", exact: true }).click();
    await page.locator(".dr-mock-lineup-stage").waitFor();
    await page.getByRole("button", { name: "Shapes only", exact: true }).click();
    assert.match(await page.locator(".dr-mock-lineup-stage img").first().evaluate((el) => getComputedStyle(el).filter), /brightness\(0\)/);
    await page.getByRole("button", { name: "What it needs", exact: true }).click();
    await page.locator(".dr-mock-groups").waitFor();

    // "All together" puts every piece on one stage and still opens each one.
    await page.getByRole("button", { name: "All together", exact: true }).click();
    const together = page.getByTestId("dr-mock-together");
    await page.waitForFunction(() => {
      const imgs = [...document.querySelectorAll(".dr-mock-together-item img")];
      return imgs.length === 9 && imgs.every((img) => img.complete && img.naturalWidth > 0);
    });
    assert.equal(await together.getByRole("button").count(), 12);
    await page.screenshot({ path: join(shotsDir, "darkroom-mock-together-1920x1040.png"), fullPage: false });
    await together.getByRole("button", { name: "Signal Shed", exact: true }).click();
    assert.equal(await page.getByRole("group", { name: "Compare takes" }).getByRole("button").count(), 2);
    await page.getByRole("button", { name: "What it needs", exact: true }).click();
    await page.locator(".dr-mock-groups").waitFor();

    // Verify light theme readability (>= 4.5:1) and capture light screenshot.
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "light";
      document.documentElement.dataset.vibe = "boring";
    });
    await page.waitForTimeout(150);
    const lightChecks = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext("2d");
      const toRgb = (cssColor) => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = cssColor;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
        return [r, g, b];
      };
      const sample = (sel, bgSel) => {
        const el = document.querySelector(sel);
        const bgEl = bgSel ? document.querySelector(bgSel) : el;
        const fg = getComputedStyle(el).color;
        let bg = getComputedStyle(bgEl).backgroundColor;
        let cur = bgEl;
        while (cur && (!bg || bg === "rgba(0, 0, 0, 0)" || bg === "transparent")) {
          cur = cur.parentElement;
          bg = cur ? getComputedStyle(cur).backgroundColor : "rgb(255, 255, 255)";
        }
        return { sel, fg, bg, fgRgb: toRgb(fg), bgRgb: toRgb(bg) };
      };
      return [
        sample(".dr-mock-group-head h3", ".dr-mock-main"),
        sample(".dr-mock-group-count", ".dr-mock-main"),
        sample(".dr-mock-tile-label", ".dr-mock-main"),
        sample(".dr-mock-summary", ".dr-mock-viewbar"),
        sample(".dr-mock-viewbar button[aria-pressed='true']", ".dr-mock-viewbar button[aria-pressed='true']"),
        sample(".dr-mock-aside-muted", ".dr-mock-aside"),
        sample(".dr-mock-aside-note", ".dr-mock-aside"),
        sample(".dr-mock-take-label", ".dr-mock-take"),
        sample(".dr-mock-missing-box", ".dr-mock-main"),
      ];
    });
    for (const check of lightChecks) {
      const ratio = contrastRatio(check.fgRgb, check.bgRgb);
      assert.ok(ratio >= 4.5, `Light contrast ${check.sel}: ${ratio.toFixed(2)}:1 (fg=${check.fg}, bg=${check.bg})`);
    }
    await page.screenshot({ path: join(shotsDir, "darkroom-mock-light-1920x1040.png"), fullPage: false });

    // Verify plain mode fallback (data-plain="1") strips border-image and keeps solid borders.
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
      document.documentElement.dataset.plain = "1";
    });
    await page.waitForTimeout(100);
    const plainStyles = await page.evaluate(() => ({
      b1BorderImage: getComputedStyle(document.querySelector(".dr-mock-aside button.mock-b1")).borderImageSource,
      b2BorderImage: getComputedStyle(document.querySelector(".dr-mock-aside button.mock-b2")).borderImageSource,
      missingBorderStyle: getComputedStyle(document.querySelector(".dr-mock-missing-box")).borderTopStyle,
    }));
    assert.equal(plainStyles.b1BorderImage, "none");
    assert.equal(plainStyles.b2BorderImage, "none");
    assert.equal(plainStyles.missingBorderStyle, "solid");
    await page.screenshot({ path: join(shotsDir, "darkroom-mock-plain-1920x1040.png"), fullPage: false });

    // Verify filtering keeps the unit summary consistent (does not mix filtered made with unfiltered missing).
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByRole("searchbox", { name: "Search art" }).fill("Signal");
    assert.equal(await page.getByTestId("dr-mock-summary").textContent(), "10 made, 2 to review, 3 missing");
    await page.getByRole("searchbox", { name: "Search art" }).fill("");
    await page.getByRole("button", { name: "Filter", exact: true }).click();

    assert.equal(generationPosts, 0, "Nothing is sent until the owner asks");

    await page.evaluate(() => { delete document.documentElement.dataset.plain; });
    await page.setViewportSize({ width: 1440, height: 900 });
    // The button lists what goes out first. Esc and Cancel send nothing.
    const make = page.getByRole("button", { name: "Make the 3 missing", exact: true });
    const list = page.getByRole("form", { name: "Ask for the missing art" });
    await make.click();
    assert.equal(await list.getByRole("checkbox").count(), 3);
    await page.screenshot({ path: join(shotsDir, "darkroom-confirm-1440x900.png") });
    await page.keyboard.press("Escape");
    await list.waitFor({ state: "detached" });
    await make.click();
    await list.getByRole("checkbox", { name: "Night Pilot" }).uncheck();
    await list.getByRole("button", { name: "Ask for 2 pieces", exact: true }).waitFor();
    await list.getByRole("checkbox", { name: "Night Pilot" }).check();
    assert.equal(generationPosts, 0, "Opening the list sends nothing");

    // A failed send says so and keeps the list; nothing is marked as asked for.
    await list.getByRole("button", { name: "Ask for 3 pieces", exact: true }).click();
    await page.locator(".dr-mock-alerts [role='alert']").waitFor();
    const ask = list.getByRole("button", { name: "Ask for 3 pieces", exact: true });
    await ask.waitFor();
    assert.equal(await page.locator(".dr-mock-missing-box[data-asked]").count(), 0);

    // Art that landed since the page loaded is left out, and a double click still sends once.
    acceptInput = true;
    const nightPilot = { ...generatedPayload[0], path: "art/alpha/night_pilot.png", name: "night_pilot.png" };
    pngByPath.set(nightPilot.path, pngByPath.get(generatedPayload[0].path));
    generatedItems = [...generatedPayload, nightPilot];
    const before = sentTexts.length;
    await ask.evaluate((button) => { button.click(); button.click(); });
    await page.getByText("Asked Overlord for 2 pieces.", { exact: true }).waitFor();
    assert.equal(sentTexts.length, before + 1, "One click, one brief");
    assert.match(sentTexts.at(-1).path, /rn-lead\/input$/);
    assert.match(sentTexts.at(-1).body, /North Gate/);
    assert.match(sentTexts.at(-1).body, /Signal Flag/);
    assert.match(sentTexts.at(-1).body, /Match the style of: /);
    assert.doesNotMatch(sentTexts.at(-1).body, /Night Pilot/);
    assert.equal(await page.locator(".dr-mock-missing-box[data-asked]").count(), 2);

    // The piece that had landed is on the shelf without a reload, and nothing is left to ask for.
    await page.locator(".dr-mock-tile", { hasText: "Night Pilot" }).locator("img").waitFor();
    assert.equal(await page.getByTestId("dr-mock-summary").textContent(), "11 made, 2 to review, 2 asked for, 0 missing");
    assert.equal(await page.getByRole("button", { name: /^Make the/ }).count(), 0);
    await page.getByTestId("dr-mock-waiting").getByText(/Waiting for 2 pieces/).waitFor();
    await page.screenshot({ path: join(shotsDir, "darkroom-waiting-1440x900.png") });

    // "Painting" is only said while a painter is running a job that names the piece.
    agents.push({ ...agents[0], id: "rn-paint", title: "North Gate", status: "running", labels: { team: project.id, lane: project.id, role: "implement", profile: "Art Painter" } });
    await page.locator(".dr-mock-missing-box[data-painting]", { hasText: "Painting" }).waitFor();
    assert.equal(await page.locator(".dr-mock-missing-box[data-painting]").count(), 1);
    assert.equal(await page.getByTestId("dr-mock-summary").textContent(), "11 made, 2 to review, 1 being painted, 1 asked for, 0 missing");

    // Asked-for art shows up by itself when it is done, waiting for a look.
    const northGate = { ...generatedPayload[6], path: "art/alpha/north_gate.png", name: "north_gate.png", takeLabel: undefined };
    pngByPath.set(northGate.path, pngByPath.get(generatedPayload[6].path));
    generatedItems = [...generatedItems, northGate];
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const arrived = page.getByRole("group", { name: "Just arrived" });
    await arrived.getByRole("button", { name: "North Gate", exact: true }).click();
    assert.equal(await page.locator(".dr-mock-tile", { hasText: "North Gate" }).getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(".dr-mock-tile-missing", { hasText: "North Gate" }).count(), 0);
    await page.getByTestId("dr-mock-waiting").getByText(/Waiting for 1 piece\./).waitFor();

    // Compare takes at full size and pick the other one: it becomes the only one kept.
    await page.locator(".dr-mock-tile", { hasText: "Signal Shed" }).click();
    await page.getByRole("button", { name: "Compare bigger", exact: true }).click();
    const big = page.getByRole("group", { name: "Takes of Signal Shed" });
    await page.waitForFunction(() => [...document.querySelectorAll(".dr-mock-compare img")].filter((img) => img.naturalWidth).length === 2);
    await page.screenshot({ path: join(shotsDir, "darkroom-compare-1440x900.png") });
    assert.equal(await big.locator("figure[data-keeping]").count(), 1);
    await big.getByRole("button", { name: "✓ Keep this take", exact: true }).click();
    await page.getByText("Keeping this take of Signal Shed.", { exact: true }).waitFor();
    assert.deepEqual(statusPosts.map(({ path, verdict }) => [path, verdict]),
      [["art/alpha/signal_shed_v2.png", "PASS"], ["art/alpha/signal_shed_v1.png", "NEEDS_REVIEW"]]);
    assert.equal(await big.locator("figure[data-keeping]").count(), 1);
    await page.keyboard.press("Escape");
    await page.locator(".dr-mock-groups").waitFor();

    // The big single view picks the same way: the earlier pick gives up its mark.
    await compare.getByRole("button").nth(1).click();
    await page.getByRole("button", { name: "Say what’s off", exact: true }).click();
    await page.getByTestId("darkroom-stage").waitFor();
    await page.getByRole("button", { name: "✓ Keep this take", exact: true }).click();
    await page.getByText("Keeping this take.", { exact: true }).waitFor();
    assert.deepEqual(statusPosts.slice(2).map(({ path, verdict }) => [path, verdict]),
      [["art/alpha/signal_shed_v1.png", "PASS"], ["art/alpha/signal_shed_v2.png", "NEEDS_REVIEW"]]);
    await page.getByRole("button", { name: "← Board", exact: true }).click();

    // A refused pick says why and changes nothing.
    refuseStatus = true;
    await compare.getByRole("button").nth(1).click();
    await page.locator(".dr-mock-aside").getByRole("button", { name: "✓ Keep this take" }).click();
    await page.getByText("Only your own device can change art.", { exact: true }).waitFor();

    // A new take shows as asked for until it lands next to the others.
    await page.locator(".dr-mock-aside").getByRole("button", { name: "New take", exact: true }).click();
    await page.getByRole("button", { name: "Send request", exact: true }).click();
    await page.locator(".dr-mock-take-waiting").waitFor();
    const shed3 = { ...generatedPayload[6], path: "art/alpha/signal_shed_v3.png", name: "signal_shed_v3.png", takeLabel: undefined };
    pngByPath.set(shed3.path, pngByPath.get(generatedPayload[6].path));
    // A very full project: a long shelf is cut, evidence pictures stay out, and what is missing stays in sight.
    projectFiles = [...Array.from({ length: 300 }, (_, i) => `public/ui/icon_n${i}x.png`), ...Array.from({ length: 50 }, (_, i) => `docs/ux/proof_n${i}x.png`)];
    generatedItems = [...generatedItems, shed3];
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByText("A new take is here.", { exact: true }).waitFor();
    assert.equal(await page.locator(".dr-mock-take-waiting").count(), 0);
    assert.equal(await page.locator(".dr-new-take-pill").count(), 0, "Fallback take clears waiting without claiming exact New highlight");
    assert.equal(await compare.getByRole("button").count(), 3);
    await places.getByRole("button", { name: "All", exact: true }).click();
    await page.getByRole("button", { name: "Show all 301", exact: true }).waitFor();
    assert.ok(await page.locator(".dr-mock-tile").count() < 60);
    await page.locator(".dr-mock-tile-missing", { hasText: "Signal Flag" }).waitFor();
    await page.getByRole("button", { name: "Do they match?", exact: true }).click();
    await page.getByRole("button", { name: "Screens and buttons", exact: true }).click();
    await page.getByText("1 to 8 of 301", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByText("9 to 16 of 301", { exact: true }).waitFor();
    await page.getByRole("button", { name: "What it needs", exact: true }).click();
    await page.setViewportSize({ width: 1920, height: 1040 });
    await page.screenshot({ path: join(shotsDir, "darkroom-full-1920x1040.png") });

    // Verify skin OFF reverts cleanly to legacy ArtBoard DOM and preserves Missing-only + Add Slot.
    await page.evaluate(() => {
      delete document.documentElement.dataset.plain;
      delete document.documentElement.dataset.skin;
      localStorage.setItem("vs.skin", "off");
      window.dispatchEvent(new Event("vs:skin-changed"));
    });
    await page.locator(".dr-board-controls").waitFor();
    assert.equal(await page.locator(".dr-mock-body").count(), 0);
    assert.equal(await page.getByRole("button", { name: "+ Add Slot", exact: true }).count(), 0);
    assert.equal(generationPosts, sentTexts.length);
    assert.equal(sentTexts.length, before + 2, "Turning the skin off sends nothing");
    assert.deepEqual(errors, []);
  });
});

for (const localAccess of ["owner", "read-only", "owner-playtest"]) {
  test(`Darkroom send controls on a device with ${localAccess} access`, { skip }, async (t) => {
    const mine = localAccess === "owner";
    const now = new Date().toISOString();
    const agent = (id, title, role, profile) => ({
      id, title, provider: "fixture", model: null, status: "idle",
      labels: { team: project.id, lane: project.id, role, ...(profile && { profile }) },
      cwd: "/fixture/VibeSquad", createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false,
    });
    const agents = [agent("rn-lead", "Overlord", "lead"), agent("rn-art", "Painter", "implement", "Art Painter")];
    let posts = 0;
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        label: `darkroom-send-${localAccess}`,
        url: null,
        contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
        initScript: `localStorage.setItem("vs.vibePicked", "1");
          localStorage.setItem("vs.shell", "v2");
          localStorage.setItem("vs.skin", "final-mock");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));`,
        routes: (context) => context.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          const path = url.pathname;
          const json = (body) => route.fulfill({ json: body });
          if (path.endsWith("/input")) { posts += 1; return json({ ok: true }); }
          if (path === "/api/teams") return json(TEAMS_REGISTRY);
          if (path === "/__vibesquad/health" || path === "/api/health") return json({ ok: true, localAccess, role: localAccess === "read-only" ? null : localAccess });
          if (path === "/__vibesquad/runner/status") return json({ enabled: true });
          if (path === "/__vibesquad/runner/events") {
            return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents })}\n\n` });
          }
          if (path === "/__vibesquad/scheduler/status") {
            return json({ ok: true, projects: { vibesquad: { project: "vibesquad", held: false, waveNumber: 2 } }, work: [], events: [], pending: {} });
          }
          if (path === "/__vibesquad/decisions" || path === "/__vibesquad/proposals/find") return json({ ok: true, items: [] });
          if (path === "/__vibesquad/proposals/stages") return json({ ok: true, stages: {} });
          if (path === "/__vibesquad/leave") return json({ ok: true, projects: [{ id: "vibesquad", keepBuilding: false }] });
          if (path === "/__vibesquad/log") return json([]);
          if (path === "/__vibesquad/first-run/status" || path.startsWith("/api/storybook/")) return route.fulfill({ status: 404 });
          if (path === "/__vibesquad/files") return json({ cwd: "/fixture/VibeSquad", files: [], truncated: false });
          if (path === "/__vibesquad/darkroom/generated") {
            return json({ items: generatedPayload, counts: { generated: generatedPayload.length, scratch: 0, repoScratch: 0 }, truncated: false });
          }
          if (path === "/__vibesquad/darkroom/asset") {
            const bytes = pngByPath.get(url.searchParams.get("path"));
            return bytes ? route.fulfill({ contentType: "image/png", body: bytes }) : route.fulfill({ status: 404 });
          }
          if (path === "/__vibesquad/fs/read") {
            return url.searchParams.get("path") === "art/darkroom-board.json" ? json({ slots: fixtures.slots }) : route.fulfill({ status: 404, json: { error: "not found" } });
          }
          if (path.endsWith("/timeline")) return json({ entries: [], hasOlder: false });
          if (path.startsWith("/__vibesquad/")) return json({ ok: true });
          return route.continue();
        }),
        defaultTimeout: 15_000,
      });
      await page.goto(`${baseUrl}/?team=${project.id}`, { waitUntil: "domcontentloaded" });
      await page.locator("#station-tab-darkroom").click();
      const root = page.locator(".dr-mock-root");
      await root.waitFor();
      await page.getByRole("toolbar", { name: "Places" }).getByRole("button", { name: "Alpha", exact: true }).click();
      const reason = "Only your own device can send this";
      const check = async (button) => {
        await button.waitFor();
        const name = await button.textContent();
        assert.equal(await button.isEnabled(), mine, `${name} enabled`);
        const title = await button.getAttribute("title");
        if (mine) assert.notEqual(title, reason, name);
        else assert.equal(title, reason, name);
      };
      await check(root.getByRole("button", { name: "Make the 3 missing", exact: true }));
      assert.equal(await root.getByText("You can look here, but only your own device can ask for art or pick takes.", { exact: true }).count(), mine ? 0 : 1);
      await root.locator(".dr-mock-tile-missing", { hasText: "Night Pilot" }).click();
      await check(root.locator(".dr-mock-aside").getByRole("button", { name: "Make it", exact: true }));
      await root.locator(".dr-mock-tile", { hasText: "Signal Shed" }).click();
      await check(root.getByRole("button", { name: "New take", exact: true }));
      await root.getByRole("group", { name: "Compare takes" }).getByRole("button", { name: /Take 2/ }).click();
      await check(root.getByRole("button", { name: "✓ Keep this take", exact: true }));
      await root.getByRole("button", { name: "Say what’s off", exact: true }).click();
      await page.getByTestId("darkroom-stage").waitFor();
      await page.screenshot({ path: join(shotsDir, `darkroom-stage-${localAccess}.png`) });
      await check(root.locator(".dr-send"));
      await check(root.getByRole("button", { name: "✎ Send Fixes" }));
      await check(root.getByRole("button", { name: "↻ New Take" }));
      assert.equal(await root.getByLabel("Optional take tweak").isEnabled(), mine);
      assert.equal(await root.getByLabel("Send to", { exact: true }).isEnabled(), mine);
      assert.equal(await root.getByText(`${reason}.`, { exact: true }).count(), mine ? 0 : 1);
      assert.equal(posts, 0);
    });
  });
}
