import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_CUTOUT_COLOR,
  MAX_EDIT_DIMENSION,
  MAX_SLICES,
  applyCutoutToImageData,
  clampCropRect,
  computeResizeForDimension,
  computeSliceGrid,
  computeWholePixelResize,
  cropRectFromPoints,
  dimensionsForScale,
  formatWholePixelScale,
  fullCropRect,
  isPngPath,
  isScaleWithinBounds,
  mapServerTakeToAsset,
  normalizeHexColor,
  parseHexColor,
  projectNameFromCwd,
  resizeCropHandle,
  rgbToHex,
} from "../src/darkroomEditLogic.ts";

test("isPngPath identifies PNG files case-insensitively", () => {
  assert.equal(isPngPath("art/hero.png"), true);
  assert.equal(isPngPath("art/HERO.PNG"), true);
  assert.equal(isPngPath("art/hero.webp"), false);
  assert.equal(isPngPath("art/hero.jpg"), false);
  assert.equal(isPngPath("art/hero.png.bak"), false);
});

test("clampCropRect clamps coordinates and dimensions inside image bounds", () => {
  const image = { width: 64, height: 48 };
  assert.deepEqual(fullCropRect(image), { x: 0, y: 0, width: 64, height: 48 });
  assert.deepEqual(clampCropRect({ x: -10, y: -5, width: 20, height: 15 }, image), { x: 0, y: 0, width: 20, height: 15 });
  assert.deepEqual(clampCropRect({ x: 50, y: 40, width: 30, height: 30 }, image), { x: 50, y: 40, width: 14, height: 8 });
  assert.deepEqual(clampCropRect({ x: 99, y: 99, width: 0, height: -4 }, image), { x: 63, y: 47, width: 1, height: 1 });
  assert.deepEqual(clampCropRect({ x: 1.6, y: 2.4, width: 10.6, height: 8.2 }, image), { x: 2, y: 2, width: 11, height: 8 });
});

test("resizeCropHandle moves box and resizes all corner/edge handles within bounds", () => {
  const image = { width: 64, height: 64 };
  const start = { x: 10, y: 12, width: 20, height: 24 };

  // Move stays clamped to image edges
  assert.deepEqual(resizeCropHandle(start, "move", { x: 100, y: -50 }, image), { x: 44, y: 0, width: 20, height: 24 });
  assert.deepEqual(resizeCropHandle(start, "move", { x: -100, y: 100 }, image), { x: 0, y: 40, width: 20, height: 24 });

  // Corners resize independently and never invert below 1px
  assert.deepEqual(resizeCropHandle(start, "nw", { x: -4, y: -2 }, image), { x: 6, y: 10, width: 24, height: 26 });
  assert.deepEqual(resizeCropHandle(start, "se", { x: 10, y: 10 }, image), { x: 10, y: 12, width: 30, height: 34 });
  assert.deepEqual(resizeCropHandle(start, "nw", { x: 50, y: 50 }, image), { x: 29, y: 35, width: 1, height: 1 });
  assert.deepEqual(resizeCropHandle(start, "ne", { x: 100, y: -100 }, image), { x: 10, y: 0, width: 54, height: 36 });
  assert.deepEqual(resizeCropHandle(start, "sw", { x: -100, y: 100 }, image), { x: 0, y: 12, width: 30, height: 52 });

  // Edges resize only the targeted axis
  assert.deepEqual(resizeCropHandle(start, "e", { x: 5, y: 20 }, image), { x: 10, y: 12, width: 25, height: 24 });
  assert.deepEqual(resizeCropHandle(start, "s", { x: 20, y: 5 }, image), { x: 10, y: 12, width: 20, height: 29 });

  // Two-point crop creation
  assert.deepEqual(cropRectFromPoints({ x: 30, y: 40 }, { x: 10, y: 15 }, image), { x: 10, y: 15, width: 20, height: 25 });
});

test("whole-pixel resize handles integer upscales, reciprocal downscales, aspect lock, and caps", () => {
  const image = { width: 64, height: 32 };

  assert.equal(formatWholePixelScale(2), "2×");
  assert.equal(formatWholePixelScale(0.5), "1/2×");
  assert.equal(formatWholePixelScale(1 / 3), "1/3×");

  assert.deepEqual(dimensionsForScale(image, 3), { width: 192, height: 96 });
  assert.deepEqual(dimensionsForScale(image, 0.5), { width: 32, height: 16 });
  assert.equal(isScaleWithinBounds({ width: 5000, height: 100 }, 2), false);
  assert.equal(isScaleWithinBounds({ width: 1024, height: 1024 }, 4), true);

  // Exact upscale
  const up2 = computeWholePixelResize(image, 128, 64);
  assert.equal(up2.valid, true);
  assert.equal(up2.exact, true);
  assert.equal(up2.scale, 2);
  assert.equal(up2.label, "2×");

  // Exact reciprocal downscale
  const down2 = computeWholePixelResize(image, 32, 16);
  assert.equal(down2.valid, true);
  assert.equal(down2.exact, true);
  assert.equal(down2.scale, 0.5);
  assert.equal(down2.label, "1/2×");

  // Non-whole-pixel target suggests nearest crisp step
  const nonInt = computeWholePixelResize(image, 100, 50);
  assert.equal(nonInt.valid, false);
  assert.equal(nonInt.exact, false);
  assert.equal(nonInt.nearestScale, 2);
  assert.equal(nonInt.nearestWidth, 128);
  assert.equal(nonInt.nearestHeight, 64);
  assert.match(nonInt.error ?? "", /Nearest step: 2×/);

  // Oversized dimension refused
  const over = computeWholePixelResize(image, MAX_EDIT_DIMENSION + 1, 32);
  assert.equal(over.valid, false);
  assert.match(over.error ?? "", /8192/);

  // Aspect lock adjusts opposite dimension proportionally
  assert.deepEqual(computeResizeForDimension(image, "width", 128, true, image), { width: 128, height: 64 });
  assert.deepEqual(computeResizeForDimension(image, "height", 16, true, image), { width: 32, height: 16 });
  assert.deepEqual(computeResizeForDimension(image, "width", 100, false, image), { width: 100, height: 32 });
});

test("color helpers parse and normalize hex values", () => {
  assert.deepEqual(parseHexColor(DEFAULT_CUTOUT_COLOR), { r: 255, g: 0, b: 255 });
  assert.deepEqual(parseHexColor("#f0f"), { r: 255, g: 0, b: 255 });
  assert.equal(parseHexColor("not-a-color"), null);
  assert.equal(rgbToHex(15, 0, 255), "#0f00ff");
  assert.equal(normalizeHexColor("F0F"), "#ff00ff");
  assert.equal(normalizeHexColor("#12345"), null);
});

test("applyCutoutToImageData matches Chebyshev tolerance and edgeFlood semantics", () => {
  // 5x5 image: magenta border, dark wall around center, interior magenta pixel at (2,2)
  const w = 5;
  const h = 5;
  const makeImg = () => {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const off = (y * w + x) * 4;
        const isWall = (x >= 1 && x <= 3 && y >= 1 && y <= 3) && !(x === 2 && y === 2);
        const isNearMagenta = x === 0 && y === 0;
        data[off] = isWall ? 20 : isNearMagenta ? 250 : 255;
        data[off + 1] = isWall ? 20 : isNearMagenta ? 5 : 0;
        data[off + 2] = isWall ? 30 : isNearMagenta ? 250 : 255;
        data[off + 3] = 255;
      }
    }
    return data;
  };

  // Edge flood with tolerance 0 keeps (0,0) and interior (2,2)
  const flood0 = makeImg();
  const removed0 = applyCutoutToImageData(flood0, w, h, { color: "#ff00ff", tolerance: 0, edgeFlood: true });
  assert.equal(removed0, 15);
  assert.equal(flood0[3], 255); // (0,0) near-magenta kept at tolerance 0
  assert.equal(flood0[(2 * w + 2) * 4 + 3], 255); // interior magenta preserved

  // Edge flood with tolerance 5 clears (0,0) but still preserves interior (2,2)
  const flood5 = makeImg();
  const removed5 = applyCutoutToImageData(flood5, w, h, { color: "#ff00ff", tolerance: 5, edgeFlood: true });
  assert.equal(removed5, 16);
  assert.equal(flood5[3], 0);
  assert.equal(flood5[(2 * w + 2) * 4 + 3], 255);

  // Global cutout clears interior (2,2) as well
  const global5 = makeImg();
  const removedGlobal = applyCutoutToImageData(global5, w, h, { color: "#ff00ff", tolerance: 5, edgeFlood: false });
  assert.equal(removedGlobal, 17);
  assert.equal(global5[(2 * w + 2) * 4 + 3], 0);
});

test("computeSliceGrid handles rows×cols, cell W×H, uneven refusal, and slice caps", () => {
  const image = { width: 64, height: 32 };

  const grid = computeSliceGrid(image, { mode: "grid", cols: 4, rows: 2 });
  assert.equal(grid.valid, true);
  assert.equal(grid.cellWidth, 16);
  assert.equal(grid.cellHeight, 16);
  assert.equal(grid.cellCount, 8);
  assert.deepEqual(grid.linesX, [16, 32, 48]);
  assert.deepEqual(grid.linesY, [16]);

  const byCell = computeSliceGrid(image, { mode: "cell", cellWidth: 32, cellHeight: 16 });
  assert.equal(byCell.valid, true);
  assert.equal(byCell.cols, 2);
  assert.equal(byCell.rows, 2);
  assert.equal(byCell.cellCount, 4);

  const uneven = computeSliceGrid(image, { mode: "grid", cols: 3, rows: 2 });
  assert.equal(uneven.valid, false);
  assert.match(uneven.error ?? "", /does not evenly divide/);

  const tooMany = computeSliceGrid({ width: 512, height: 512 }, { mode: "grid", cols: 32, rows: 16 }, false);
  assert.equal(tooMany.valid, false);
  assert.match(tooMany.error ?? "", new RegExp(`max ${MAX_SLICES}`));

  const skipEmptyOk = computeSliceGrid({ width: 512, height: 512 }, { mode: "grid", cols: 32, rows: 16 }, true);
  assert.equal(skipEmptyOk.valid, true);
});

test("projectNameFromCwd and mapServerTakeToAsset format server responses cleanly", () => {
  assert.equal(projectNameFromCwd("/home/owner/projects/DemoGame/"), "DemoGame");
  const asset = mapServerTakeToAsset({
    source: "generated",
    path: "darkroom/edits/hero_v2.png",
    lane: "darkroom",
    unit: "edits",
    file: "hero_v2.png",
    name: "hero_v2.png",
    size: 420,
    width: 32,
    height: 32,
    parentTake: "generated:darkroom/edits/hero.png",
    editOp: { op: "crop", x: 0, y: 0, width: 32, height: 32 },
    ts: "2026-12-26T00:00:00.000Z",
    verdict: "NEEDS_REVIEW",
  });
  assert.equal(asset.path, "darkroom/edits/hero_v2.png");
  assert.equal(asset.folder, "darkroom/edits");
  assert.equal(asset.manifest?.source, "generated");
  assert.equal(asset.manifest?.verdict, "NEEDS_REVIEW");
});
