import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";
import pngjs from "pngjs";
import {
  MAX_DIMENSION,
  MAX_PIXEL_BUDGET_BYTES,
  cropPng,
  cutoutBackgroundPng,
  inspectPngHeader,
  resizePng,
  sliceSpriteSheetPng,
} from "../server/darkroom-image-ops.mjs";

const { PNG } = pngjs;

function makePng(width, height, pixels) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = pixels[y][x];
      const off = (y * width + x) * 4;
      png.data[off] = r;
      png.data[off + 1] = g;
      png.data[off + 2] = b;
      png.data[off + 3] = a;
    }
  }
  return PNG.sync.write(png);
}

function readPixels(buf) {
  const png = PNG.sync.read(buf);
  const rows = [];
  for (let y = 0; y < png.height; y++) {
    const row = [];
    for (let x = 0; x < png.width; x++) {
      const off = (y * png.width + x) * 4;
      row.push([
        png.data[off],
        png.data[off + 1],
        png.data[off + 2],
        png.data[off + 3],
      ]);
    }
    rows.push(row);
  }
  return { width: png.width, height: png.height, rows };
}

function makeFakeIhdrPng(width, height, { ihdrLength = 13, chunkType = "IHDR" } = {}) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(ihdrLength, 8);
  buf.write(chunkType, 12, 4, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // RGBA
  return buf;
}

const R = [255, 0, 0, 255];
const G = [0, 255, 0, 255];
const B = [0, 0, 255, 255];
const Y = [255, 255, 0, 255];
const M = [255, 0, 255, 255];
const K = [0, 0, 0, 255];
const W = [255, 255, 255, 255];
const T = [0, 0, 0, 0];

test("MAX_DIMENSION is 8192", () => {
  assert.equal(MAX_DIMENSION, 8192);
});

test("inspectPngHeader accepts valid PNGs and Uint8Array slices", () => {
  const src = makePng(3, 2, [
    [R, G, B],
    [Y, M, K],
  ]);
  const padded = new Uint8Array(src.length + 6);
  padded.set(src, 3);
  const view = padded.subarray(3, 3 + src.length);

  assert.deepEqual(inspectPngHeader(src), {
    width: 3,
    height: 2,
    bitDepth: 8,
    colorType: 6,
  });
  assert.deepEqual(inspectPngHeader(view), {
    width: 3,
    height: 2,
    bitDepth: 8,
    colorType: 6,
  });
});

test("inspectPngHeader and ops refuse malformed or oversized (>8192) PNG headers before allocation", () => {
  const badInputs = [
    ["empty buffer", Buffer.alloc(0)],
    ["short buffer", Buffer.alloc(16)],
    ["bad signature", Buffer.from("not-a-png-file-at-all-even-if-33-bytes-long")],
    ["wrong chunk type", makeFakeIhdrPng(4, 4, { chunkType: "XXXX" })],
    ["bad ihdr length", makeFakeIhdrPng(4, 4, { ihdrLength: 12 })],
    ["zero width", makeFakeIhdrPng(0, 4)],
    ["zero height", makeFakeIhdrPng(4, 0)],
    ["width > 8192", makeFakeIhdrPng(8193, 1)],
    ["height > 8192", makeFakeIhdrPng(1, 8193)],
    ["huge dimensions", makeFakeIhdrPng(0xffffffff, 0xffffffff)],
  ];

  for (const [label, buf] of badInputs) {
    assert.throws(() => inspectPngHeader(buf), RangeError, `inspectPngHeader: ${label}`);
    assert.throws(() => cropPng(buf, { x: 0, y: 0, width: 1, height: 1 }), RangeError, `cropPng: ${label}`);
    assert.throws(() => resizePng(buf, { scale: 2 }), RangeError, `resizePng: ${label}`);
    assert.throws(() => cutoutBackgroundPng(buf), RangeError, `cutoutBackgroundPng: ${label}`);
    assert.throws(() => sliceSpriteSheetPng(buf, { cols: 1, rows: 1 }), RangeError, `sliceSpriteSheetPng: ${label}`);
  }

  assert.throws(() => inspectPngHeader("not a buffer"), TypeError);
  assert.throws(() => inspectPngHeader(null), TypeError);
});

test("cropPng extracts exact pixels and preserves alpha", () => {
  const semi = [12, 34, 56, 128];
  const src = makePng(4, 3, [
    [R, G, B, Y],
    [M, semi, T, W],
    [K, R, G, B],
  ]);

  const cropped = cropPng(src, { x: 1, y: 1, width: 2, height: 2 });
  assert.deepEqual(readPixels(cropped), {
    width: 2,
    height: 2,
    rows: [
      [semi, T],
      [R, G],
    ],
  });

  // Full-image crop matches exactly
  const full = cropPng(src, { x: 0, y: 0, width: 4, height: 3 });
  assert.deepEqual(readPixels(full), readPixels(src));
});

test("cropPng refuses invalid bounds before allocating", () => {
  const src = makePng(4, 3, [
    [R, G, B, Y],
    [M, K, T, W],
    [K, R, G, B],
  ]);

  assert.throws(() => cropPng(src), TypeError);
  assert.throws(() => cropPng(src, { x: -1, y: 0, width: 2, height: 2 }), RangeError);
  assert.throws(() => cropPng(src, { x: 0, y: -1, width: 2, height: 2 }), RangeError);
  assert.throws(() => cropPng(src, { x: 0, y: 0, width: 0, height: 2 }), RangeError);
  assert.throws(() => cropPng(src, { x: 0, y: 0, width: 2, height: 0 }), RangeError);
  assert.throws(() => cropPng(src, { x: 0, y: 0, width: 8193, height: 1 }), RangeError);
  assert.throws(() => cropPng(src, { x: 3, y: 0, width: 2, height: 2 }), RangeError);
  assert.throws(() => cropPng(src, { x: 0, y: 2, width: 1, height: 2 }), RangeError);
  assert.throws(() => cropPng(src, { x: 0.5, y: 0, width: 1, height: 1 }), RangeError);
});

test("resizePng handles 2x, 3x, 1x and 0.5x/1/3 nearest-neighbor steps with exact pixels", () => {
  const src = makePng(2, 2, [
    [R, G],
    [B, T],
  ]);

  const x1 = resizePng(src, { scale: 1 });
  assert.deepEqual(readPixels(x1), readPixels(src));

  const x2 = resizePng(src, { scale: 2 });
  assert.deepEqual(readPixels(x2), {
    width: 4,
    height: 4,
    rows: [
      [R, R, G, G],
      [R, R, G, G],
      [B, B, T, T],
      [B, B, T, T],
    ],
  });

  const x3 = resizePng(src, { scale: 3 });
  assert.deepEqual(readPixels(x3), {
    width: 6,
    height: 6,
    rows: [
      [R, R, R, G, G, G],
      [R, R, R, G, G, G],
      [R, R, R, G, G, G],
      [B, B, B, T, T, T],
      [B, B, B, T, T, T],
      [B, B, B, T, T, T],
    ],
  });

  // Exact round-trips back to 2x2
  assert.deepEqual(readPixels(resizePng(x2, { scale: 0.5 })), readPixels(src));
  assert.deepEqual(readPixels(resizePng(x3, { scale: 1 / 3 })), readPixels(src));

  // Downscale samples top-left pixel of each NxN block (zero blur)
  const mixed4 = makePng(4, 4, [
    [R, W, G, K],
    [W, W, K, K],
    [B, K, Y, W],
    [K, K, W, W],
  ]);
  assert.deepEqual(readPixels(resizePng(mixed4, { scale: 0.5 })), {
    width: 2,
    height: 2,
    rows: [
      [R, G],
      [B, Y],
    ],
  });

  // Non-divisible downscale floors to complete blocks
  const odd5 = makePng(5, 3, [
    [R, W, G, W, B],
    [W, W, W, W, W],
    [Y, W, K, W, M],
  ]);
  assert.deepEqual(readPixels(resizePng(odd5, { scale: 0.5 })), {
    width: 2,
    height: 1,
    rows: [[R, G]],
  });
});

test("resizePng refuses invalid scale and outputs exceeding 8192 px", () => {
  const src = makePng(2, 2, [
    [R, G],
    [B, Y],
  ]);

  assert.throws(() => resizePng(src), TypeError);
  assert.throws(() => resizePng(src, { scale: 0 }), RangeError);
  assert.throws(() => resizePng(src, { scale: -2 }), RangeError);
  assert.throws(() => resizePng(src, { scale: 1.5 }), RangeError);
  assert.throws(() => resizePng(src, { scale: 0.7 }), RangeError);
  assert.throws(() => resizePng(src, { scale: 0.3 }), RangeError);
  assert.throws(() => resizePng(src, { scale: Number.NaN }), RangeError);
  assert.throws(() => resizePng(src, { scale: Number.POSITIVE_INFINITY }), RangeError);
  assert.throws(() => resizePng(src, { scale: 1 / 4 }), RangeError); // produces 0x0

  // 4097 x 1 scaled 2x would be 8194 x 2 > 8192 — refused before allocation
  const wideRow = [Array.from({ length: 4097 }, () => R)];
  const wide = makePng(4097, 1, wideRow);
  assert.throws(() => resizePng(wide, { scale: 2 }), RangeError);
});

test("cutoutBackgroundPng edge-flood removes border magenta while keeping inside magenta intact", () => {
  const src = makePng(5, 5, [
    [M, M, M, M, M],
    [M, K, K, K, M],
    [M, K, M, K, M],
    [M, K, K, K, M],
    [M, M, M, M, M],
  ]);

  // Default: color=#ff00ff, tolerance=0, edgeFlood=true
  const flooded = cutoutBackgroundPng(src);
  assert.deepEqual(readPixels(flooded), {
    width: 5,
    height: 5,
    rows: [
      [T, T, T, T, T],
      [T, K, K, K, T],
      [T, K, M, K, T],
      [T, K, K, K, T],
      [T, T, T, T, T],
    ],
  });

  // Global mode (edgeFlood: false) removes interior magenta too
  const global = cutoutBackgroundPng(src, { color: "#ff00ff", tolerance: 0, edgeFlood: false });
  assert.deepEqual(readPixels(global), {
    width: 5,
    height: 5,
    rows: [
      [T, T, T, T, T],
      [T, K, K, K, T],
      [T, K, T, K, T],
      [T, K, K, K, T],
      [T, T, T, T, T],
    ],
  });
});

test("cutoutBackgroundPng uses 4-connectivity and stops at transparent barriers", () => {
  // Diagonal K pixels seal interior M at (2, 2) against 4-connected flood
  const diagonal = makePng(5, 5, [
    [M, M, M, M, M],
    [M, M, K, M, M],
    [M, K, M, K, M],
    [M, M, K, M, M],
    [M, M, M, M, M],
  ]);
  assert.deepEqual(readPixels(cutoutBackgroundPng(diagonal, { color: "#f0f", edgeFlood: true })), {
    width: 5,
    height: 5,
    rows: [
      [T, T, T, T, T],
      [T, T, K, T, T],
      [T, K, M, K, T],
      [T, T, K, T, T],
      [T, T, T, T, T],
    ],
  });

  // Transparent ring isolates an interior M pixel even without an opaque outline
  const transparentRing = makePng(3, 3, [
    [T, T, T],
    [T, M, T],
    [T, T, T],
  ]);
  assert.deepEqual(
    readPixels(cutoutBackgroundPng(transparentRing, { color: { r: 255, g: 0, b: 255 }, edgeFlood: true })),
    readPixels(transparentRing),
  );
});

test("cutoutBackgroundPng applies max-channel tolerance and validates options", () => {
  const near = [245, 10, 245, 255]; // max channel diff from #ff00ff = 10
  const outside = [244, 0, 255, 255]; // max channel diff = 11
  const src = makePng(4, 1, [[M, near, outside, K]]);

  const cut = cutoutBackgroundPng(src, {
    color: { r: 255, g: 0, b: 255 },
    tolerance: 10,
    edgeFlood: false,
  });
  assert.deepEqual(readPixels(cut), {
    width: 4,
    height: 1,
    rows: [[T, T, outside, K]],
  });

  // Edge flood with tolerance also keeps matching interior pixels isolated
  const ring = makePng(5, 5, [
    [near, near, near, near, near],
    [near, K, K, K, near],
    [near, K, near, K, near],
    [near, K, K, K, near],
    [near, near, near, near, near],
  ]);
  assert.deepEqual(readPixels(cutoutBackgroundPng(ring, { tolerance: 10, edgeFlood: true })), {
    width: 5,
    height: 5,
    rows: [
      [T, T, T, T, T],
      [T, K, K, K, T],
      [T, K, near, K, T],
      [T, K, K, K, T],
      [T, T, T, T, T],
    ],
  });

  assert.throws(() => cutoutBackgroundPng(src, null), TypeError);
  assert.throws(() => cutoutBackgroundPng(src, { color: "magenta" }), RangeError);
  assert.throws(() => cutoutBackgroundPng(src, { color: { r: 256, g: 0, b: 0 } }), RangeError);
  assert.throws(() => cutoutBackgroundPng(src, { color: { r: -1, g: 0, b: 0 } }), RangeError);
  assert.throws(() => cutoutBackgroundPng(src, { color: 123 }), TypeError);
  assert.throws(() => cutoutBackgroundPng(src, { tolerance: -1 }), RangeError);
  assert.throws(() => cutoutBackgroundPng(src, { tolerance: 256 }), RangeError);
  assert.throws(() => cutoutBackgroundPng(src, { edgeFlood: "yes" }), TypeError);
});

test("sliceSpriteSheetPng slices 2x2 sheet by cell size or cols/rows and skips empty cells", () => {
  const ghost = [255, 0, 0, 0]; // RGB set but alpha 0 => empty
  const sheet = makePng(4, 4, [
    [R, G, T, ghost],
    [B, Y, T, T],
    [T, T, K, W],
    [T, T, M, R],
  ]);

  const bySize = sliceSpriteSheetPng(sheet, { cellWidth: 2, cellHeight: 2 });
  assert.equal(bySize.length, 4);
  assert.deepEqual(
    bySize.map(({ index, row, col, x, y, width, height }) => ({ index, row, col, x, y, width, height })),
    [
      { index: 0, row: 0, col: 0, x: 0, y: 0, width: 2, height: 2 },
      { index: 1, row: 0, col: 1, x: 2, y: 0, width: 2, height: 2 },
      { index: 2, row: 1, col: 0, x: 0, y: 2, width: 2, height: 2 },
      { index: 3, row: 1, col: 1, x: 2, y: 2, width: 2, height: 2 },
    ],
  );
  assert.deepEqual(readPixels(bySize[0].data).rows, [
    [R, G],
    [B, Y],
  ]);
  assert.deepEqual(readPixels(bySize[1].data).rows, [
    [T, ghost],
    [T, T],
  ]);
  assert.deepEqual(readPixels(bySize[2].data).rows, [
    [T, T],
    [T, T],
  ]);
  assert.deepEqual(readPixels(bySize[3].data).rows, [
    [K, W],
    [M, R],
  ]);

  const byGrid = sliceSpriteSheetPng(sheet, { cols: 2, rows: 2 });
  assert.equal(byGrid.length, 4);
  assert.deepEqual(readPixels(byGrid[0].data), readPixels(bySize[0].data));
  assert.deepEqual(readPixels(byGrid[3].data), readPixels(bySize[3].data));

  const nonEmpty = sliceSpriteSheetPng(sheet, { cols: 2, rows: 2, skipEmpty: true });
  assert.equal(nonEmpty.length, 2);
  assert.deepEqual(
    nonEmpty.map(({ index, row, col, x, y }) => ({ index, row, col, x, y })),
    [
      { index: 0, row: 0, col: 0, x: 0, y: 0 },
      { index: 3, row: 1, col: 1, x: 2, y: 2 },
    ],
  );
  assert.deepEqual(readPixels(nonEmpty[0].data).rows, [
    [R, G],
    [B, Y],
  ]);
  assert.deepEqual(readPixels(nonEmpty[1].data).rows, [
    [K, W],
    [M, R],
  ]);
});

test("sliceSpriteSheetPng refuses invalid grid specs and uneven dimensions", () => {
  const sheet = makePng(4, 4, [
    [R, G, B, Y],
    [M, K, W, T],
    [R, G, B, Y],
    [M, K, W, T],
  ]);

  assert.throws(() => sliceSpriteSheetPng(sheet), TypeError);
  assert.throws(() => sliceSpriteSheetPng(sheet, {}), RangeError);
  assert.throws(
    () => sliceSpriteSheetPng(sheet, { cellWidth: 2, cellHeight: 2, cols: 2, rows: 2 }),
    RangeError,
  );
  assert.throws(() => sliceSpriteSheetPng(sheet, { cellWidth: 2 }), RangeError);
  assert.throws(() => sliceSpriteSheetPng(sheet, { cols: 2 }), RangeError);
  assert.throws(() => sliceSpriteSheetPng(sheet, { cellWidth: 3, cellHeight: 2 }), RangeError);
  assert.throws(() => sliceSpriteSheetPng(sheet, { cols: 3, rows: 2 }), RangeError);
  assert.throws(() => sliceSpriteSheetPng(sheet, { cellWidth: 0, cellHeight: 2 }), RangeError);
  assert.throws(() => sliceSpriteSheetPng(sheet, { cols: 8193, rows: 1 }), RangeError);
  assert.throws(() => sliceSpriteSheetPng(sheet, { cellWidth: 2, cellHeight: 2, skipEmpty: 1 }), TypeError);
});

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function buildRawPng({ width, height, bitDepth = 8, colorType = 6, interlace = 0, rawData }) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = interlace;
  const idat = deflateSync(rawData);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

test("H1: refuses CRC-valid small-IHDR interlaced (Adam7) IDAT bomb across all ops with bounded memory and time", () => {
  // 1x1 Adam7 RGBA PNG should inflate to exactly 5 bytes (1 filter + 4 RGBA).
  // Pack 64 MiB of zeros into a tiny CRC-valid IDAT (~65 KiB compressed).
  const bomb = buildRawPng({
    width: 1,
    height: 1,
    bitDepth: 8,
    colorType: 6,
    interlace: 1,
    rawData: Buffer.alloc(64 * 1024 * 1024, 0),
  });
  assert.ok(bomb.length < 256 * 1024, `expected compact bomb, got ${bomb.length} bytes`);

  const heapBefore = process.memoryUsage().heapUsed;
  const rssBefore = process.memoryUsage().rss;
  const t0 = performance.now();

  assert.throws(() => cropPng(bomb, { x: 0, y: 0, width: 1, height: 1 }), /expands past the expected 5 bytes/i);
  assert.throws(() => resizePng(bomb, { scale: 2 }), /expands past the expected 5 bytes/i);
  assert.throws(() => cutoutBackgroundPng(bomb), /expands past the expected 5 bytes/i);
  assert.throws(() => sliceSpriteSheetPng(bomb, { cols: 1, rows: 1 }), /expands past the expected 5 bytes/i);

  const elapsedMs = performance.now() - t0;
  const heapDelta = process.memoryUsage().heapUsed - heapBefore;
  const rssDelta = process.memoryUsage().rss - rssBefore;
  assert.ok(elapsedMs < 500, `bomb refusal took too long: ${elapsedMs.toFixed(1)} ms`);
  assert.ok(heapDelta < 16 * 1024 * 1024, `heap grew too much: ${heapDelta} bytes`);
  assert.ok(rssDelta < 32 * 1024 * 1024, `rss grew too much: ${rssDelta} bytes`);

  // A valid 1x1 Adam7 interlaced PNG still decodes cleanly.
  const validInterlaced = buildRawPng({
    width: 1,
    height: 1,
    bitDepth: 8,
    colorType: 6,
    interlace: 1,
    rawData: Buffer.from([0, 10, 20, 30, 255]),
  });
  assert.deepEqual(readPixels(cropPng(validInterlaced, { x: 0, y: 0, width: 1, height: 1 })), {
    width: 1,
    height: 1,
    rows: [[[10, 20, 30, 255]]],
  });
});

test("L3: legitimate 16-bit PNGs decode across ops while oversized 16-bit headers fail pixel budget before allocation", () => {
  // Valid 2x2 16-bit RGBA PNG: 2 rows * (1 filter + 2 * 8 bytes) = 34 bytes
  const raw = Buffer.alloc(34, 0);
  // Row 0: (0,0) = red, (1,0) = green
  raw[1] = 0xff; raw[2] = 0xff; raw[7] = 0xff; raw[8] = 0xff;
  raw[11] = 0xff; raw[12] = 0xff; raw[15] = 0xff; raw[16] = 0xff;
  // Row 1: (0,1) = blue, (1,1) = magenta
  raw[22] = 0xff; raw[23] = 0xff; raw[24] = 0xff; raw[25] = 0xff;
  raw[26] = 0xff; raw[27] = 0xff; raw[30] = 0xff; raw[31] = 0xff; raw[32] = 0xff; raw[33] = 0xff;

  const png16 = buildRawPng({ width: 2, height: 2, bitDepth: 16, colorType: 6, rawData: raw });
  assert.deepEqual(inspectPngHeader(png16), { width: 2, height: 2, bitDepth: 16, colorType: 6 });
  assert.deepEqual(readPixels(cropPng(png16, { x: 0, y: 0, width: 2, height: 1 })), {
    width: 2,
    height: 1,
    rows: [[R, G]],
  });
  assert.equal(sliceSpriteSheetPng(png16, { cols: 2, rows: 2 }).length, 4);

  // 8192x8192 16-bit needs 512 MiB > MAX_PIXEL_BUDGET_BYTES (256 MiB): refused at header check before decode.
  const huge16 = makeFakeIhdrPng(8192, 8192);
  huge16[24] = 16; // 16-bit
  huge16[25] = 6;  // RGBA
  assert.ok(8192 * 8192 * 8 > MAX_PIXEL_BUDGET_BYTES);
  assert.throws(() => inspectPngHeader(huge16), /16-bit.*pixel memory budget/i);
  assert.throws(() => cropPng(huge16, { x: 0, y: 0, width: 1, height: 1 }), /pixel memory budget/i);
  assert.throws(() => sliceSpriteSheetPng(huge16, { cols: 1, rows: 1 }), /pixel memory budget/i);
});

test("M1: sliceSpriteSheetPng stops inside the loop as soon as maxSlices is passed with skipEmpty", () => {
  // 64x64 grid (4096 non-empty 1x1 cells): should stop immediately at the 4th non-empty cell, not encode 4096 PNGs.
  const png = new PNG({ width: 64, height: 64 });
  png.data.fill(255);
  const sheet = PNG.sync.write(png);

  const t0 = performance.now();
  assert.throws(
    () => sliceSpriteSheetPng(sheet, { cols: 64, rows: 64, skipEmpty: true, maxSlices: 3 }),
    /max 3/i,
  );
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 200, `early-stop slice cap took too long: ${elapsedMs.toFixed(1)} ms`);

  // Exactly maxSlices non-empty cells still succeeds.
  const exact = makePng(4, 2, [
    [R, T, G, T],
    [T, B, T, T],
  ]);
  const res = sliceSpriteSheetPng(exact, { cols: 4, rows: 2, skipEmpty: true, maxSlices: 3 });
  assert.equal(res.length, 3);
  assert.throws(() => sliceSpriteSheetPng(exact, { cols: 4, rows: 2, skipEmpty: true, maxSlices: 0 }), RangeError);
});
