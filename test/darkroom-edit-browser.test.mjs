import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PNG } from "pngjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const shotsDir = process.env.VS_TEST_DARKROOM_EDIT_SHOTS
  || join(homedir(), ".vibesquad", "scratch", "VibeSquad", "dr-s2-edit-ui", "shots");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const project = {
  id: "studio",
  name: "Studio",
  color: "#9b72e8",
  paths: ["Studio"],
  lanes: [{ id: "studio", name: "Studio", hub: true, paths: ["Studio"] }],
};
const TEAMS_REGISTRY = { teams: [project], revision: "darkroom-edit" };

function makeMagentaSprite(w = 64, h = 64) {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (w * y + x) << 2;
      const inBorder = x < 8 || y < 8 || x >= w - 8 || y >= h - 8;
      const isGem = x >= 24 && x < 40 && y >= 22 && y < 38;
      const isInteriorMagenta = x >= 30 && x < 34 && y >= 28 && y < 32;
      const isFrame = x >= 12 && x < w - 12 && y >= 12 && y < h - 12 && (x < 16 || y < 16 || x >= w - 16 || y >= h - 16);
      const color = inBorder
        ? [255, 0, 255, 255]
        : isInteriorMagenta
          ? [255, 0, 255, 255]
          : isGem
            ? [79, 214, 207, 255]
            : isFrame
              ? [155, 114, 232, 255]
              : [42, 28, 76, 255];
      png.data[i] = color[0];
      png.data[i + 1] = color[1];
      png.data[i + 2] = color[2];
      png.data[i + 3] = color[3];
    }
  }
  return PNG.sync.write(png);
}

function makeSpriteSheet(w = 64, h = 64) {
  const png = new PNG({ width: w, height: h });
  const cellColors = [
    [155, 114, 232, 255],
    [79, 214, 207, 255],
    [255, 196, 108, 255],
    [121, 223, 168, 255],
  ];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (w * y + x) << 2;
      const idx = (y >= 32 ? 2 : 0) + (x >= 32 ? 1 : 0);
      const lx = x % 32;
      const ly = y % 32;
      const inside = lx >= 4 && lx < 28 && ly >= 4 && ly < 28;
      const c = inside ? cellColors[idx] : [20, 12, 38, 255];
      png.data[i] = c[0];
      png.data[i + 1] = c[1];
      png.data[i + 2] = c[2];
      png.data[i + 3] = c[3];
    }
  }
  return PNG.sync.write(png);
}

const spritePng = makeMagentaSprite(64, 64);
const sheetPng = makeSpriteSheet(64, 64);

test("Darkroom Fix picture toolbar: crop, resize, cutout preview + eyedropper, slice grid, non-PNG, dark & light shots", { skip }, async (t) => {
  mkdirSync(shotsDir, { recursive: true });
  const now = new Date().toISOString();
  const agents = [
    {
      id: "rn-lead", title: "Overlord", provider: "fixture", model: null, status: "idle",
      labels: { team: project.id, lane: project.id, role: "lead" },
      cwd: "/fixture/Studio", createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false,
    },
  ];

  const items = [
    {
      source: "generated",
      path: "darkroom/edits/hero.png",
      name: "hero.png",
      ext: "png",
      size: spritePng.length,
      modifiedAt: "2026-12-26T01:00:00Z",
      lane: "darkroom",
      unit: "edits",
      file: "hero.png",
      verdict: "NEEDS_REVIEW",
    },
    {
      source: "generated",
      path: "darkroom/edits/sheet.png",
      name: "sheet.png",
      ext: "png",
      size: sheetPng.length,
      modifiedAt: "2026-12-26T01:00:00Z",
      lane: "darkroom",
      unit: "edits",
      file: "sheet.png",
      verdict: "NEEDS_REVIEW",
    },
    {
      source: "generated",
      path: "darkroom/edits/photo.webp",
      name: "photo.webp",
      ext: "webp",
      size: spritePng.length,
      modifiedAt: "2026-12-26T01:00:00Z",
      lane: "darkroom",
      unit: "edits",
      file: "photo.webp",
      verdict: "NEEDS_REVIEW",
    },
  ];

  const editPosts = [];
  const slicePosts = [];
  let version = 2;

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const errors = [];
    const { page } = await openPage({
      label: "darkroom-edit",
      url: null,
      contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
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
        if (url.pathname === "/__vibesquad/files") {
          return route.fulfill({ json: { cwd: "/fixture/Studio", files: [], truncated: false } });
        }
        if (url.pathname === "/__vibesquad/darkroom/generated") {
          return route.fulfill({
            json: {
              items,
              total: items.length,
              offset: 0,
              limit: 1000,
              hasMore: false,
              nextOffset: null,
              counts: { generated: items.length, scratch: 0, repoScratch: 0 },
              verdicts: {},
              truncated: false,
              skippedFolders: [],
            },
          });
        }
        if (url.pathname === "/__vibesquad/darkroom/asset") {
          const path = url.searchParams.get("path") ?? "";
          if (path.includes("sheet")) return route.fulfill({ contentType: "image/png", body: sheetPng });
          return route.fulfill({ contentType: "image/png", body: spritePng });
        }
        if (url.pathname === "/__vibesquad/darkroom/edit") {
          const body = route.request().postDataJSON();
          editPosts.push(body);
          const v = version++;
          const stem = body.path.split("/").pop().replace(/\.png$/i, "").replace(/_v\d+$/i, "");
          const fileName = `${stem}_v${v}.png`;
          const newPath = `darkroom/edits/${fileName}`;
          const take = {
            source: "generated",
            path: newPath,
            lane: "darkroom",
            unit: "edits",
            file: fileName,
            name: fileName,
            size: spritePng.length,
            width: body.op === "crop" ? body.params.width : body.op === "resize" ? 64 * body.params.scale : 64,
            height: body.op === "crop" ? body.params.height : body.op === "resize" ? 64 * body.params.scale : 64,
            parentTake: `${body.source}:${body.path}`,
            editOp: { op: body.op, ...body.params },
            ts: new Date().toISOString(),
            verdict: "NEEDS_REVIEW",
          };
          items.push({
            source: "generated",
            path: newPath,
            name: fileName,
            ext: "png",
            size: take.size,
            modifiedAt: take.ts,
            lane: "darkroom",
            unit: "edits",
            file: fileName,
            verdict: "NEEDS_REVIEW",
          });
          return route.fulfill({ json: { ok: true, take } });
        }
        if (url.pathname === "/__vibesquad/darkroom/slice") {
          const body = route.request().postDataJSON();
          slicePosts.push(body);
          const cols = body.params.cols ?? 2;
          const rows = body.params.rows ?? 2;
          const count = cols * rows;
          const takes = [];
          for (let i = 0; i < count; i++) {
            const idx = String(i + 1).padStart(2, "0");
            const fileName = `sheet_slice_${idx}.png`;
            const newPath = `darkroom/edits/${fileName}`;
            const take = {
              source: "generated",
              path: newPath,
              lane: "darkroom",
              unit: "edits",
              file: fileName,
              name: fileName,
              size: 1200,
              width: 32,
              height: 32,
              index: i,
              row: Math.floor(i / cols),
              col: i % cols,
              parentTake: `${body.source}:${body.path}`,
              editOp: { op: "slice", cols, rows, skipEmpty: body.params.skipEmpty },
              ts: new Date().toISOString(),
              verdict: "NEEDS_REVIEW",
            };
            takes.push(take);
            items.push({
              source: "generated",
              path: newPath,
              name: fileName,
              ext: "png",
              size: take.size,
              modifiedAt: take.ts,
              lane: "darkroom",
              unit: "edits",
              file: fileName,
              verdict: "NEEDS_REVIEW",
            });
          }
          return route.fulfill({ json: { ok: true, count: takes.length, totalBytes: takes.length * 1200, takes } });
        }
        if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
        return route.continue();
      }),
      defaultTimeout: 15_000,
    });
    page.on("pageerror", (e) => errors.push(e.message));

    const openAsset = async (fileName) => {
      await page.getByTestId("dr-browse-card").filter({ hasText: fileName }).locator(".dr-browse-tile").dblclick();
      await page.getByTestId("darkroom-stage").waitFor();
      await page.getByTestId("dr-fix-picture-btn").waitFor();
      await page.waitForFunction(() => {
        const btn = document.querySelector('[data-testid="dr-fix-picture-btn"]');
        return btn && !btn.hasAttribute("disabled");
      });
    };

    await page.goto(`${baseUrl}/?team=${project.id}`, { waitUntil: "domcontentloaded" });
    await page.locator("#station-tab-darkroom").click();
    await page.getByRole("button", { name: "Review pile" }).click();
    await page.getByTestId("dr-browse").waitFor();

    // Open hero.png inspect stage
    await openAsset("hero.png");

    // Open Fix picture toolbar -> Crop mode screenshot (dark)
    await page.getByTestId("dr-fix-picture-btn").click();
    const toolbar = page.getByTestId("dr-edit-toolbar");
    await toolbar.waitFor();
    await page.getByTestId("dr-edit-overlay").waitFor();

    // Set crop via inputs and verify clamped pixel readout + drag handle
    await toolbar.getByLabel("Crop X").fill("8");
    await toolbar.getByLabel("Crop Y").fill("8");
    await toolbar.getByLabel("Crop width").fill("48");
    await toolbar.getByLabel("Crop height").fill("48");
    await page.screenshot({ path: join(shotsDir, "dark-crop-1920x1080.png") });

    // Drag bottom-right crop handle left/up slightly
    const seHandle = page.locator('.dr-edit-crop-handle[data-handle="se"]');
    const hBox = await seHandle.boundingBox();
    assert.ok(hBox, "SE crop handle visible");
    await page.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(hBox.x + hBox.width / 2 - 40, hBox.y + hBox.height / 2 - 40, { steps: 4 });
    await page.mouse.up();
    const draggedW = Number(await toolbar.getByLabel("Crop width").inputValue());
    assert.ok(draggedW < 48 && draggedW >= 1, `Expected SE drag to shrink width below 48, got ${draggedW}`);

    // Save crop -> auto-selects hero_v2.png while hero.png remains in take strip
    await toolbar.getByRole("button", { name: "Save as new take" }).click();
    await page.getByRole("status").filter({ hasText: "hero_v2.png" }).waitFor();
    assert.equal(editPosts.length, 1);
    assert.equal(editPosts[0].op, "crop");
    assert.equal(editPosts[0].params.width, draggedW);
    assert.match(await page.locator(".dr-preview-heading strong").textContent(), /hero_v2\.png/);
    assert.equal(await page.locator(".dr-take-strip button").count(), 2, "Original + new take stay in take strip");

    // Re-open Fix picture -> Cut background mode (magenta preset + live checkerboard preview + eyedropper)
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="dr-fix-picture-btn"]');
      return btn && !btn.hasAttribute("disabled");
    });
    await page.getByTestId("dr-fix-picture-btn").click();
    await toolbar.getByRole("tab", { name: "Cut background" }).click();
    await page.getByTestId("dr-edit-cutout-canvas").waitFor();
    assert.equal(await page.locator(".dr-stage-image").evaluate((el) => getComputedStyle(el).opacity), "0", "Base image hidden behind live cutout canvas");
    await page.screenshot({ path: join(shotsDir, "dark-cutout-1920x1080.png") });

    // Switch to light theme & capture Cut background screenshot
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "light");
    });
    await page.screenshot({ path: join(shotsDir, "light-cutout-1920x1080.png") });
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "dark");
    });

    // Eyedropper click samples a pixel from the image (corner pixel is magenta #ff00ff)
    await toolbar.getByRole("button", { name: "Eyedropper" }).click();
    const stageBox = await page.getByTestId("darkroom-stage").boundingBox();
    assert.ok(stageBox);
    await page.mouse.click(stageBox.x + stageBox.width / 2, stageBox.y + stageBox.height / 2);
    const sampledHex = await toolbar.getByLabel("Cutout hex color").inputValue();
    assert.match(sampledHex, /^#[0-9a-f]{6}$/i);

    await toolbar.getByRole("button", { name: "Magenta" }).click();
    await toolbar.getByLabel("Color tolerance").fill("12");
    await toolbar.getByRole("button", { name: "Save as new take" }).click();
    await page.getByRole("status").filter({ hasText: "hero_v3.png" }).waitFor();
    assert.equal(editPosts[1].op, "cutout");
    assert.equal(editPosts[1].params.color, "#ff00ff");
    assert.equal(editPosts[1].params.tolerance, 12);
    assert.equal(editPosts[1].params.edgeFlood, true);

    // Resize mode: whole-pixel pill + non-integer snap suggestion + save
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="dr-fix-picture-btn"]');
      return btn && !btn.hasAttribute("disabled");
    });
    await page.getByTestId("dr-fix-picture-btn").click();
    await toolbar.getByRole("tab", { name: "Resize" }).click();
    await toolbar.getByLabel("Resize width").fill("100");
    assert.match(await page.getByTestId("dr-edit-resize-summary").textContent(), /Nearest step: 2×/);
    await toolbar.getByRole("button", { name: "Snap to 2×" }).click();
    assert.equal(await toolbar.getByLabel("Resize width").inputValue(), "128");
    await toolbar.getByRole("button", { name: "Save as new take" }).click();
    await page.getByRole("status").filter({ hasText: "hero_v4.png" }).waitFor();
    assert.equal(editPosts[2].op, "resize");
    assert.equal(editPosts[2].params.scale, 2);

    // Return to board -> open sheet.png -> Slice sheet grid overlay + uneven refusal + save 2x2
    await page.getByRole("button", { name: "← Board" }).click();
    await page.getByTestId("dr-browse").waitFor();
    await openAsset("sheet.png");
    await page.getByTestId("dr-fix-picture-btn").click();
    await toolbar.getByRole("tab", { name: "Slice sheet" }).click();
    await toolbar.getByLabel("Grid columns").fill("3");
    assert.match(await page.getByTestId("dr-edit-slice-summary").textContent(), /does not evenly divide/);
    assert.equal(await toolbar.locator(".dr-edit-save").isDisabled(), true);

    await toolbar.getByLabel("Grid columns").fill("2");
    await toolbar.getByLabel("Grid rows").fill("2");
    assert.match(await page.getByTestId("dr-edit-slice-summary").textContent(), /2×2 grid · 4 slices/);
    assert.equal(await page.locator(".dr-edit-grid line:not(.dr-edit-grid-outline)").count(), 2, "2x2 grid draws 1 vertical + 1 horizontal divider");
    assert.equal(await page.locator(".dr-edit-grid line.dr-edit-grid-outline").count(), 2, "2x2 grid draws dark outline under each divider");
    await page.screenshot({ path: join(shotsDir, "dark-slice-1920x1080.png") });
    await toolbar.locator(".dr-edit-save").click();
    await page.getByRole("status").filter({ hasText: "4 slices" }).waitFor();
    assert.equal(slicePosts.length, 1);
    assert.deepEqual(slicePosts[0].params, { cols: 2, rows: 2, skipEmpty: false });
    assert.match(await page.locator(".dr-preview-heading strong").textContent(), /sheet_slice_01\.png/);

    // Non-PNG (.webp) shows notice, disables server Save, offers Download PNG copy
    await page.getByRole("button", { name: "← Board" }).click();
    await page.getByTestId("dr-browse").waitFor();
    await openAsset("photo.webp");
    await page.getByTestId("dr-fix-picture-btn").click();
    await toolbar.getByText(/not a PNG/i).waitFor();
    assert.equal(await toolbar.locator(".dr-edit-save").isDisabled(), true);
    assert.equal(await toolbar.getByRole("button", { name: "Download PNG copy" }).isVisible(), true);

    // Light theme crop screenshot on valid PNG to verify contrast & layout
    await page.getByRole("button", { name: "← Board" }).click();
    await page.getByTestId("dr-browse").waitFor();
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "light");
    });
    await openAsset("hero.png");
    await page.getByTestId("dr-fix-picture-btn").click();
    await page.getByTestId("dr-edit-toolbar").waitFor();
    await page.screenshot({ path: join(shotsDir, "light-crop-1920x1080.png") });

    assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join("; ")}`);
  });
});

function makeLightSprite(w = 64, h = 64) {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (w * y + x) << 2;
      const border = x < 4 || y < 4 || x >= w - 4 || y >= h - 4;
      const cross = Math.abs(x - w / 2) < 4 || Math.abs(y - h / 2) < 4;
      const color = border
        ? [225, 222, 232, 255]
        : cross
          ? [190, 210, 225, 255]
          : [250, 249, 252, 255];
      png.data[i] = color[0];
      png.data[i + 1] = color[1];
      png.data[i + 2] = color[2];
      png.data[i + 3] = color[3];
    }
  }
  return PNG.sync.write(png);
}

const lightSpritePng = makeLightSprite(64, 64);

function boxesOverlap(a, b, tolerance = 0.5) {
  return (
    a.x + tolerance < b.x + b.width
    && a.x + a.width - tolerance > b.x
    && a.y + tolerance < b.y + b.height
    && a.y + a.height - tolerance > b.y
  );
}

test("Darkroom Fix picture 390px phone touch targets, no overflow, handle hit areas, outlines, and dark+light shots", { skip }, async (t) => {
  mkdirSync(shotsDir, { recursive: true });
  const now = new Date().toISOString();
  const agents = [
    {
      id: "rn-lead", title: "Overlord", provider: "fixture", model: null, status: "idle",
      labels: { team: project.id, lane: project.id, role: "lead" },
      cwd: "/fixture/Studio", createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false,
    },
  ];
  const items = [
    {
      source: "generated",
      path: "darkroom/edits/demo_badge.png",
      name: "demo_badge.png",
      ext: "png",
      size: lightSpritePng.length,
      modifiedAt: "2026-12-26T01:00:00Z",
      lane: "darkroom",
      unit: "edits",
      file: "demo_badge.png",
      verdict: "NEEDS_REVIEW",
    },
    {
      source: "generated",
      path: "darkroom/edits/demo_sheet.png",
      name: "demo_sheet.png",
      ext: "png",
      size: sheetPng.length,
      modifiedAt: "2026-12-26T01:00:00Z",
      lane: "darkroom",
      unit: "edits",
      file: "demo_sheet.png",
      verdict: "NEEDS_REVIEW",
    },
  ];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const errors = [];
    const { page } = await openPage({
      label: "darkroom-edit-phone",
      url: null,
      contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, colorScheme: "dark" },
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
        if (url.pathname === "/__vibesquad/files") {
          return route.fulfill({ json: { cwd: "/fixture/Studio", files: [], truncated: false } });
        }
        if (url.pathname === "/__vibesquad/darkroom/generated") {
          return route.fulfill({
            json: {
              items,
              total: items.length,
              offset: 0,
              limit: 1000,
              hasMore: false,
              nextOffset: null,
              counts: { generated: items.length, scratch: 0, repoScratch: 0 },
              verdicts: {},
              truncated: false,
              skippedFolders: [],
            },
          });
        }
        if (url.pathname === "/__vibesquad/darkroom/asset") {
          const path = url.searchParams.get("path") ?? "";
          if (path.includes("sheet")) return route.fulfill({ contentType: "image/png", body: sheetPng });
          return route.fulfill({ contentType: "image/png", body: lightSpritePng });
        }
        if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
        return route.continue();
      }),
      defaultTimeout: 15_000,
    });
    page.on("pageerror", (e) => errors.push(e.message));

    const assertPhoneFitAndTouch = async (mode) => {
      const dims = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        smallControls: [
          ...document.querySelectorAll('.dr-edit-bar button, .dr-edit-bar input[type="number"], .dr-edit-bar input[type="text"], .dr-stage-header button, .dr-stage-header input, .dr-preview .dr-toolbar button'),
        ]
          .map((el) => {
            const r = el.getBoundingClientRect();
            return { tag: el.tagName, text: (el.textContent || el.getAttribute("aria-label") || "").trim(), h: r.height, w: r.width };
          })
          .filter((item) => item.w > 0 && item.h > 0 && item.h < 43.5),
      }));
      assert.ok(dims.scrollWidth <= dims.innerWidth, `${mode}: horizontal overflow (${dims.scrollWidth} > ${dims.innerWidth})`);
      assert.deepEqual(dims.smallControls, [], `${mode}: controls shorter than 44px: ${JSON.stringify(dims.smallControls)}`);
    };

    const setTheme = async (theme) => {
      await page.evaluate((next) => {
        document.documentElement.setAttribute("data-theme", next);
      }, theme);
    };

    const openAsset = async (fileName) => {
      await page.getByTestId("dr-browse-card").filter({ hasText: fileName }).locator(".dr-browse-tile").dblclick();
      await page.getByTestId("darkroom-stage").waitFor();
      await page.getByTestId("dr-fix-picture-btn").waitFor();
      await page.waitForFunction(() => {
        const btn = document.querySelector('[data-testid="dr-fix-picture-btn"]');
        return btn && !btn.hasAttribute("disabled");
      });
    };

    await page.goto(`${baseUrl}/?team=${project.id}&dr=${project.id}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Review pile" }).click();
    await page.getByTestId("dr-browse").waitFor();
    await openAsset("demo_badge.png");
    await page.getByTestId("dr-fix-picture-btn").click();
    const toolbar = page.getByTestId("dr-edit-toolbar");
    await toolbar.waitFor();

    // Crop mode (dark + light), dark outline present, 44px hit area on normal crop
    await toolbar.getByLabel("Crop X").fill("8");
    await toolbar.getByLabel("Crop Y").fill("8");
    await toolbar.getByLabel("Crop width").fill("48");
    await toolbar.getByLabel("Crop height").fill("48");
    await assertPhoneFitAndTouch("crop");
    assert.equal(await page.locator(".dr-edit-crop-rect-outline").count(), 1, "Crop outline stroke visible on light pictures");
    const seHit = await page.locator('.dr-edit-crop-hit[data-handle-hit="se"]').boundingBox();
    assert.ok(seHit && seHit.width >= 43 && seHit.height >= 43, `Expected ~44px crop hit area, got ${JSON.stringify(seHit)}`);
    await page.screenshot({ path: join(shotsDir, "phone-dark-crop-390x844.png") });
    await setTheme("light");
    await assertPhoneFitAndTouch("crop-light");
    await page.screenshot({ path: join(shotsDir, "phone-light-crop-390x844.png") });
    await setTheme("dark");

    // Small crop (8x8): adjacent handle hit areas must not overlap/swallow each other
    await toolbar.getByLabel("Crop width").fill("8");
    await toolbar.getByLabel("Crop height").fill("8");
    const hitBoxes = await page.locator(".dr-edit-crop-hit").evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        return { id: el.getAttribute("data-handle-hit"), x: r.x, y: r.y, width: r.width, height: r.height };
      }),
    );
    for (let i = 0; i < hitBoxes.length; i++) {
      for (let j = i + 1; j < hitBoxes.length; j++) {
        assert.equal(
          boxesOverlap(hitBoxes[i], hitBoxes[j]),
          false,
          `Small crop hit areas overlap: ${hitBoxes[i].id} and ${hitBoxes[j].id} (${JSON.stringify(hitBoxes[i])} vs ${JSON.stringify(hitBoxes[j])})`,
        );
      }
    }

    // Resize mode (dark + light)
    await toolbar.getByRole("tab", { name: "Resize" }).click();
    await assertPhoneFitAndTouch("resize");
    await page.screenshot({ path: join(shotsDir, "phone-dark-resize-390x844.png") });
    await setTheme("light");
    await assertPhoneFitAndTouch("resize-light");
    await page.screenshot({ path: join(shotsDir, "phone-light-resize-390x844.png") });
    await setTheme("dark");

    // Cut background mode (dark + light)
    await toolbar.getByRole("tab", { name: "Cut background" }).click();
    await page.getByTestId("dr-edit-cutout-canvas").waitFor();
    await assertPhoneFitAndTouch("cutout");
    await page.screenshot({ path: join(shotsDir, "phone-dark-cutout-390x844.png") });
    await setTheme("light");
    await assertPhoneFitAndTouch("cutout-light");
    await page.screenshot({ path: join(shotsDir, "phone-light-cutout-390x844.png") });
    await setTheme("dark");

    // Slice mode directly on the near-white light picture (demo_badge.png)
    await toolbar.getByRole("tab", { name: "Slice sheet" }).click();
    const lightGridStyles = await page.evaluate(() => {
      const outlines = [...document.querySelectorAll(".dr-edit-grid .dr-edit-grid-outline")];
      const strokes = [...document.querySelectorAll(".dr-edit-grid rect:not(.dr-edit-grid-outline), .dr-edit-grid line:not(.dr-edit-grid-outline)")];
      return {
        outlines: outlines.map((el) => {
          const cs = getComputedStyle(el);
          return { stroke: cs.stroke, strokeWidth: parseFloat(cs.strokeWidth) };
        }),
        strokes: strokes.map((el) => {
          const cs = getComputedStyle(el);
          return { stroke: cs.stroke, strokeWidth: parseFloat(cs.strokeWidth) };
        }),
      };
    });
    assert.ok(lightGridStyles.outlines.length >= 3, "Slice grid outline strokes missing on light picture");
    assert.ok(lightGridStyles.strokes.length >= 3, "Slice grid foreground strokes missing on light picture");
    for (const o of lightGridStyles.outlines) {
      assert.equal(o.stroke, "rgba(10, 6, 20, 0.9)", `Expected dark contrast outline on slice grid, got ${o.stroke}`);
      assert.ok(o.strokeWidth >= 3.5, `Expected slice grid outline >= 3.5px, got ${o.strokeWidth}`);
    }
    for (const s of lightGridStyles.strokes) {
      assert.equal(s.stroke, "rgb(79, 244, 228)", `Expected cyan foreground stroke on slice grid, got ${s.stroke}`);
      assert.ok(s.strokeWidth >= 1.5, `Expected slice grid stroke >= 1.5px, got ${s.strokeWidth}`);
    }
    await assertPhoneFitAndTouch("slice-light-pic-dark-theme");
    await page.screenshot({ path: join(shotsDir, "phone-dark-lightpic-slice-390x844.png") });
    await setTheme("light");
    await assertPhoneFitAndTouch("slice-light-pic-light-theme");
    await page.screenshot({ path: join(shotsDir, "phone-light-lightpic-slice-390x844.png") });
    await setTheme("dark");

    // Slice mode on sheet (dark + light), dark outline present
    await page.getByRole("button", { name: "← Board" }).click();
    await page.getByTestId("dr-browse").waitFor();
    await openAsset("demo_sheet.png");
    await page.getByTestId("dr-fix-picture-btn").click();
    await toolbar.getByRole("tab", { name: "Slice sheet" }).click();
    assert.ok((await page.locator(".dr-edit-grid-outline").count()) >= 3, "Slice grid outline strokes visible on light pictures");
    await assertPhoneFitAndTouch("slice");
    await page.screenshot({ path: join(shotsDir, "phone-dark-slice-390x844.png") });
    await setTheme("light");
    await assertPhoneFitAndTouch("slice-light");
    await page.screenshot({ path: join(shotsDir, "phone-light-slice-390x844.png") });

    assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join("; ")}`);
  });
});

test("Darkroom redo-arrived: New pill on board and take strip, Take N · redo N label, scroll without stealing focus, clears when opened", { skip }, async (t) => {
  mkdirSync(shotsDir, { recursive: true });
  const now = new Date().toISOString();
  const agents = [
    {
      id: "rn-lead", title: "Overlord", provider: "fixture", model: null, status: "idle",
      labels: { team: project.id, lane: project.id, role: "lead" },
      cwd: "/fixture/Studio", createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false,
    },
  ];
  let items = [
    {
      source: "generated",
      path: "darkroom/edits/demo_crate.png",
      name: "demo_crate.png",
      ext: "png",
      size: spritePng.length,
      modifiedAt: "2026-12-26T01:00:00Z",
      lane: "darkroom",
      unit: "edits",
      file: "demo_crate.png",
      kind: "prop",
      verdict: "NEEDS_REVIEW",
    },
  ];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const errors = [];
    const { page } = await openPage({
      label: "darkroom-redo-arrived",
      url: null,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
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
        if (url.pathname === "/__vibesquad/files") {
          return route.fulfill({ json: { cwd: "/fixture/Studio", files: [], truncated: false } });
        }
        if (url.pathname === "/__vibesquad/darkroom/generated") {
          return route.fulfill({
            json: {
              items,
              total: items.length,
              offset: 0,
              limit: 1000,
              hasMore: false,
              nextOffset: null,
              counts: { generated: items.length, scratch: 0, repoScratch: 0 },
              verdicts: {},
              truncated: false,
              skippedFolders: [],
            },
          });
        }
        if (url.pathname === "/__vibesquad/darkroom/asset") {
          const path = url.searchParams.get("path") ?? "";
          if (path.includes("_v2")) return route.fulfill({ contentType: "image/png", body: sheetPng });
          if (path.includes("_v3")) return route.fulfill({ contentType: "image/png", body: lightSpritePng });
          return route.fulfill({ contentType: "image/png", body: spritePng });
        }
        if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
        return route.continue();
      }),
      defaultTimeout: 15_000,
    });
    page.on("pageerror", (e) => errors.push(e.message));

    await page.goto(`${baseUrl}/?team=${project.id}&dr=${project.id}`, { waitUntil: "domcontentloaded" });
    await page.locator(".dr-mock-tile", { hasText: "Demo Crate" }).waitFor();

    // Ask for a redo from the board, focus a text field, then land an exact redo return.
    await page.locator(".dr-mock-aside").getByRole("button", { name: "New take", exact: true }).click();
    await page.getByRole("button", { name: "Send request", exact: true }).click();
    await page.locator(".dr-mock-take-waiting").waitFor();

    // Re-open the tweak text box to prove arrival scrolling never steals focus from a text field.
    await page.locator(".dr-mock-aside").getByRole("button", { name: "New take", exact: true }).click();
    const tweakInput = page.locator(".dr-mock-tweak-form input[aria-label='Optional take tweak']");
    await tweakInput.focus();
    const hadInputFocus = await tweakInput.evaluate((el) => document.activeElement === el);
    assert.equal(hadInputFocus, true);

    items = [
      ...items,
      {
        source: "generated",
        path: "darkroom/edits/demo_crate_v2.png",
        name: "demo_crate_v2.png",
        ext: "png",
        size: sheetPng.length,
        modifiedAt: new Date().toISOString(),
        lane: "darkroom",
        unit: "edits",
        file: "demo_crate_v2.png",
        kind: "prop",
        round: 2,
        parentTake: "generated:darkroom/edits/demo_crate.png",
        verdict: "NEEDS_REVIEW",
      },
    ];
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.locator(".dr-mock-tile-wrap[data-new-take='true'] .dr-new-take-pill", { hasText: "New" }).waitFor();
    await page.locator(".dr-mock-take[data-new-take='true'] .dr-new-take-pill", { hasText: "New" }).waitFor();
    assert.equal(await tweakInput.evaluate((el) => document.activeElement === el), true, "New take scroll must not steal focus from text input");
    await page.locator(".dr-mock-take", { hasText: /Take \d+ · redo 2/ }).waitFor();

    await page.screenshot({ path: join(shotsDir, "desktop-redo-arrived-board-1440x900.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: join(shotsDir, "phone-redo-arrived-board-390x844.png") });

    // Clicking the new take clears the New pill.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator(".dr-mock-take[data-new-take='true']").click();
    assert.equal(await page.locator(".dr-new-take-pill").count(), 0, "Opening new take clears New pill");

    // Open stage on demo_crate_v2, request a redo from the stage, land exact v3 (round 3).
    await page.getByRole("button", { name: "Say what’s off", exact: true }).click();
    await page.getByTestId("darkroom-stage").waitFor();
    await page.getByRole("button", { name: "↻ New Take", exact: true }).click();
    await page.locator(".dr-take-strip .dr-waiting-badge").waitFor();

    items = [
      ...items,
      {
        source: "generated",
        path: "darkroom/edits/demo_crate_v3.png",
        name: "demo_crate_v3.png",
        ext: "png",
        size: lightSpritePng.length,
        modifiedAt: new Date().toISOString(),
        lane: "darkroom",
        unit: "edits",
        file: "demo_crate_v3.png",
        kind: "prop",
        round: 3,
        parentTake: "generated:darkroom/edits/demo_crate_v2.png",
        verdict: "NEEDS_REVIEW",
      },
    ];
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.locator(".dr-take-strip button[data-new-take='true'] .dr-new-take-pill", { hasText: "New" }).waitFor();
    await page.locator(".dr-take-strip button", { hasText: /Take \d+ · redo 3/ }).waitFor();

    await page.screenshot({ path: join(shotsDir, "desktop-redo-arrived-strip-1440x900.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator(".dr-take-strip button[data-new-take='true']").scrollIntoViewIfNeeded();
    const phoneStripCheck = await page.evaluate(() => {
      const h1 = document.querySelector(".dr-stage-navigation h1")?.getBoundingClientRect();
      const strip = document.querySelector(".dr-take-strip")?.getBoundingClientRect();
      const status = document.querySelector(".dr-stage-triage [role='status']");
      const statusRect = status?.getBoundingClientRect();
      const smallControls = [
        ...document.querySelectorAll(".dr-stage-header button, .dr-stage-header input, .dr-preview .dr-toolbar button"),
      ]
        .map((el) => {
          const r = el.getBoundingClientRect();
          return { text: (el.textContent || el.getAttribute("aria-label") || "").trim(), h: r.height, w: r.width };
        })
        .filter((item) => item.w > 0 && item.h > 0 && item.h < 43.5);
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        h1: h1 ? { top: h1.top, bottom: h1.bottom, left: h1.left, right: h1.right } : null,
        strip: strip ? { top: strip.top, bottom: strip.bottom, left: strip.left, right: strip.right } : null,
        statusText: status?.textContent ?? "",
        statusRect: statusRect ? { top: statusRect.top, bottom: statusRect.bottom, left: statusRect.left, right: statusRect.right } : null,
        smallControls,
      };
    });
    assert.ok(phoneStripCheck.scrollWidth <= phoneStripCheck.innerWidth, `Phone strip overflow: ${phoneStripCheck.scrollWidth} > ${phoneStripCheck.innerWidth}`);
    assert.ok(phoneStripCheck.h1 && phoneStripCheck.strip, "Expected stage title and take strip on phone");
    assert.equal(boxesOverlap(phoneStripCheck.h1, phoneStripCheck.strip), false, `Take strip overlaps title on phone: ${JSON.stringify(phoneStripCheck.h1)} vs ${JSON.stringify(phoneStripCheck.strip)}`);
    assert.ok(phoneStripCheck.strip.top >= phoneStripCheck.h1.bottom - 0.5, `Take strip should sit below title on phone: strip.top=${phoneStripCheck.strip.top}, h1.bottom=${phoneStripCheck.h1.bottom}`);
    assert.match(phoneStripCheck.statusText, /New take arrived\./);
    assert.ok(phoneStripCheck.statusRect, "Expected visible New take arrived status rect");
    assert.ok(
      phoneStripCheck.statusRect.left >= 0 && phoneStripCheck.statusRect.right <= phoneStripCheck.innerWidth && phoneStripCheck.statusRect.top >= 0 && phoneStripCheck.statusRect.bottom <= phoneStripCheck.innerHeight,
      `New take arrived status clipped off-screen on phone: ${JSON.stringify(phoneStripCheck.statusRect)} in ${phoneStripCheck.innerWidth}x${phoneStripCheck.innerHeight}`,
    );
    assert.deepEqual(phoneStripCheck.smallControls, [], `Phone stage controls shorter than 44px: ${JSON.stringify(phoneStripCheck.smallControls)}`);
    await page.screenshot({ path: join(shotsDir, "phone-redo-arrived-strip-390x844.png") });

    // Returning to board clears the New pill after viewing the arrived take on stage.
    await page.getByRole("button", { name: "← Board" }).click();
    await page.locator(".dr-mock-groups").waitFor();
    assert.equal(await page.locator(".dr-new-take-pill").count(), 0, "Returning from viewed new take clears New pill");

    assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join("; ")}`);
  });
});

test("Darkroom redo arrival keeps open edit intact, marks New pill, and resets phone triage scroll on edit open", { skip }, async (t) => {
  const now = new Date().toISOString();
  const agents = [
    {
      id: "rn-lead", title: "Overlord", provider: "fixture", model: null, status: "idle",
      labels: { team: project.id, lane: project.id, role: "lead" },
      cwd: "/fixture/Studio", createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false,
    },
  ];
  let items = [
    {
      source: "generated",
      path: "darkroom/edits/demo_crate.png",
      name: "demo_crate.png",
      ext: "png",
      size: spritePng.length,
      modifiedAt: "2026-12-26T01:00:00Z",
      lane: "darkroom",
      unit: "edits",
      file: "demo_crate.png",
      kind: "prop",
      verdict: "NEEDS_REVIEW",
    },
  ];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const errors = [];
    const { page } = await openPage({
      label: "darkroom-redo-open-edit",
      url: null,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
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
        if (url.pathname === "/__vibesquad/files") {
          return route.fulfill({ json: { cwd: "/fixture/Studio", files: [], truncated: false } });
        }
        if (url.pathname === "/__vibesquad/darkroom/generated") {
          return route.fulfill({
            json: {
              items,
              total: items.length,
              offset: 0,
              limit: 1000,
              hasMore: false,
              nextOffset: null,
              counts: { generated: items.length, scratch: 0, repoScratch: 0 },
              verdicts: {},
              truncated: false,
              skippedFolders: [],
            },
          });
        }
        if (url.pathname === "/__vibesquad/darkroom/asset") {
          const path = url.searchParams.get("path") ?? "";
          if (path.includes("_v2")) return route.fulfill({ contentType: "image/png", body: sheetPng });
          return route.fulfill({ contentType: "image/png", body: spritePng });
        }
        if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
        return route.continue();
      }),
      defaultTimeout: 15_000,
    });
    page.on("pageerror", (e) => errors.push(e.message));

    await page.goto(`${baseUrl}/?team=${project.id}&dr=${project.id}`, { waitUntil: "domcontentloaded" });
    await page.locator(".dr-mock-tile", { hasText: "Demo Crate" }).waitFor();
    await page.getByRole("button", { name: "Say what’s off", exact: true }).click();
    await page.getByTestId("darkroom-stage").waitFor();
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="dr-fix-picture-btn"]');
      return btn && !btn.hasAttribute("disabled");
    });

    // Request a redo, then open Fix picture and enter crop edits before it arrives.
    await page.getByRole("button", { name: "↻ New Take", exact: true }).click();
    await page.locator(".dr-take-strip .dr-waiting-badge").waitFor();

    await page.getByTestId("dr-fix-picture-btn").click();
    const toolbar = page.getByTestId("dr-edit-toolbar");
    await toolbar.waitFor();
    await toolbar.getByLabel("Crop X").fill("8");
    await toolbar.getByLabel("Crop Y").fill("10");
    await toolbar.getByLabel("Crop width").fill("40");
    await toolbar.getByLabel("Crop height").fill("36");

    // Simulate exact redo arrival while editing.
    items = [
      ...items,
      {
        source: "generated",
        path: "darkroom/edits/demo_crate_v2.png",
        name: "demo_crate_v2.png",
        ext: "png",
        size: sheetPng.length,
        modifiedAt: new Date().toISOString(),
        lane: "darkroom",
        unit: "edits",
        file: "demo_crate_v2.png",
        kind: "prop",
        round: 2,
        parentTake: "generated:darkroom/edits/demo_crate.png",
        verdict: "NEEDS_REVIEW",
      },
    ];
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));

    // Waiting badge clears and New pill appears, while the edit toolbar and values stay untouched.
    await page.locator(".dr-take-strip button[data-new-take='true'] .dr-new-take-pill", { hasText: "New" }).waitFor();
    assert.equal(await page.locator(".dr-take-strip .dr-waiting-badge").count(), 0, "Waiting badge clears on arrival");
    assert.equal(await toolbar.isVisible(), true, "Open edit toolbar must stay open when redo arrives");
    assert.equal(await toolbar.getByLabel("Crop X").inputValue(), "8");
    assert.equal(await toolbar.getByLabel("Crop Y").inputValue(), "10");
    assert.equal(await toolbar.getByLabel("Crop width").inputValue(), "40");
    assert.equal(await toolbar.getByLabel("Crop height").inputValue(), "36");
    assert.equal(
      await page.locator(".dr-take-strip button[data-new-take='true']").getAttribute("aria-pressed"),
      "false",
      "Arrived take must not auto-select over an open edit",
    );

    // On phone, opening edit mode scrolls .dr-stage-triage-actions back to start so "Keep this take" isn't clipped.
    await page.getByTestId("dr-fix-picture-btn").click();
    await toolbar.waitFor({ state: "hidden" });
    await page.setViewportSize({ width: 390, height: 844 });
    const scrolledBefore = await page.evaluate(() => {
      const row = document.querySelector(".dr-stage-triage-actions");
      if (!row) return 0;
      row.scrollLeft = 200;
      return row.scrollLeft;
    });
    assert.ok(scrolledBefore > 0, `Expected .dr-stage-triage-actions to be scrollable on phone, got scrollLeft=${scrolledBefore}`);
    const openEditStatusRect = await page.evaluate(() => {
      const r = document.querySelector(".dr-stage-triage [role='status']")?.getBoundingClientRect();
      return r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, innerWidth: window.innerWidth } : null;
    });
    assert.ok(openEditStatusRect && openEditStatusRect.left >= 0 && openEditStatusRect.right <= openEditStatusRect.innerWidth,
      `Status must stay inside 390px even when action strip is scrolled: ${JSON.stringify(openEditStatusRect)}`);
    await page.getByTestId("dr-fix-picture-btn").click();
    await toolbar.waitFor();
    const scrollAfter = await page.evaluate(() => document.querySelector(".dr-stage-triage-actions")?.scrollLeft ?? -1);
    assert.equal(scrollAfter, 0, "Opening edit mode on phone must reset .dr-stage-triage-actions scrollLeft to 0");

    // Clicking the new take opens it and clears the New pill.
    await page.locator(".dr-take-strip button[data-new-take='true']").click();
    await toolbar.waitFor({ state: "hidden" });
    assert.equal(await page.locator(".dr-new-take-pill").count(), 0, "Opening the new take clears the New pill");

    assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join("; ")}`);
  });
});
