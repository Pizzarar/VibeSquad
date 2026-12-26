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
    assert.equal(await page.locator(".dr-edit-grid line").count(), 2, "2x2 grid draws 1 vertical + 1 horizontal divider");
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
