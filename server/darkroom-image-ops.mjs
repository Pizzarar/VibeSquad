import pngjs from "pngjs";

const { PNG } = pngjs;

export const MAX_DIMENSION = 8192;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MIN_IHDR_BYTES = 33; // 8 signature + 4 length + 4 "IHDR" + 13 data + 4 CRC
const IHDR_DATA_LENGTH = 13;
const SCALE_EPSILON = 1e-9;

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError("Expected a PNG Buffer or Uint8Array.");
}

function assertDimension(value, label) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_DIMENSION) {
    throw new RangeError(`${label} must be an integer between 1 and ${MAX_DIMENSION} (got ${value}).`);
  }
  return value;
}

function assertNonNegativeInt(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer (got ${value}).`);
  }
  return value;
}

/**
 * Validate a PNG's signature and IHDR header before decoding/allocating pixel buffers.
 * Refuses malformed headers and any width or height above MAX_DIMENSION (8192 px).
 *
 * @param {Buffer | Uint8Array} input
 * @returns {{ width: number, height: number, bitDepth: number, colorType: number }}
 */
export function inspectPngHeader(input) {
  const buf = toBuffer(input);
  if (buf.length < MIN_IHDR_BYTES) {
    throw new RangeError(`Invalid PNG: buffer too short (${buf.length} bytes).`);
  }
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new RangeError("Invalid PNG: missing PNG signature.");
  }
  const ihdrLength = buf.readUInt32BE(8);
  const ihdrType = buf.toString("ascii", 12, 16);
  if (ihdrType !== "IHDR" || ihdrLength !== IHDR_DATA_LENGTH) {
    throw new RangeError("Invalid PNG: missing or malformed IHDR chunk.");
  }
  const width = assertDimension(buf.readUInt32BE(16), "PNG width");
  const height = assertDimension(buf.readUInt32BE(20), "PNG height");
  return {
    width,
    height,
    bitDepth: buf[24],
    colorType: buf[25],
  };
}

function decodePng(input) {
  const buf = toBuffer(input);
  inspectPngHeader(buf);
  const png = PNG.sync.read(buf);
  assertDimension(png.width, "PNG width");
  assertDimension(png.height, "PNG height");
  return png;
}

function copyRegion(src, x, y, width, height) {
  const out = new PNG({ width, height });
  const srcStride = src.width * 4;
  const dstStride = width * 4;
  const srcXOffset = x * 4;
  for (let row = 0; row < height; row++) {
    const srcStart = (y + row) * srcStride + srcXOffset;
    src.data.copy(out.data, row * dstStride, srcStart, srcStart + dstStride);
  }
  return out;
}

function isRegionEmpty(src, x, y, width, height) {
  const srcStride = src.width * 4;
  const srcXOffset = x * 4;
  for (let row = 0; row < height; row++) {
    const rowStart = (y + row) * srcStride + srcXOffset;
    for (let col = 0; col < width; col++) {
      if (src.data[rowStart + col * 4 + 3] !== 0) return false;
    }
  }
  return true;
}

function parseColor(color) {
  if (color === undefined) {
    return { r: 255, g: 0, b: 255 };
  }
  if (typeof color === "string") {
    const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
    if (!match) {
      throw new RangeError(`Invalid hex color "${color}". Use #rrggbb or #rgb.`);
    }
    const hex = match[1];
    if (hex.length === 3) {
      return {
        r: Number.parseInt(hex[0] + hex[0], 16),
        g: Number.parseInt(hex[1] + hex[1], 16),
        b: Number.parseInt(hex[2] + hex[2], 16),
      };
    }
    return {
      r: Number.parseInt(hex.slice(0, 2), 16),
      g: Number.parseInt(hex.slice(2, 4), 16),
      b: Number.parseInt(hex.slice(4, 6), 16),
    };
  }
  if (color && typeof color === "object") {
    const { r, g, b } = color;
    for (const [channel, value] of [["r", r], ["g", g], ["b", b]]) {
      if (!Number.isInteger(value) || value < 0 || value > 255) {
        throw new RangeError(`Color channel ${channel} must be an integer between 0 and 255 (got ${value}).`);
      }
    }
    return { r, g, b };
  }
  throw new TypeError("Color must be a hex string or an { r, g, b } object.");
}

function matchesColor(data, offset, target, tolerance) {
  return (
    Math.abs(data[offset] - target.r) <= tolerance &&
    Math.abs(data[offset + 1] - target.g) <= tolerance &&
    Math.abs(data[offset + 2] - target.b) <= tolerance
  );
}

function parseWholePixelScale(scale) {
  if (typeof scale !== "number" || !Number.isFinite(scale) || scale <= 0) {
    throw new RangeError(`Scale must be a positive integer or reciprocal integer 1/n (got ${scale}).`);
  }
  if (scale >= 1) {
    if (!Number.isInteger(scale)) {
      throw new RangeError(`Upscale factor must be a whole integer (got ${scale}).`);
    }
    return { mode: "up", factor: scale };
  }
  const divisor = Math.round(1 / scale);
  if (divisor < 2 || Math.abs(scale - 1 / divisor) > SCALE_EPSILON) {
    throw new RangeError(`Downscale factor must be a reciprocal whole integer like 1/2, 1/3, 1/4 (got ${scale}).`);
  }
  return { mode: "down", factor: divisor };
}

/**
 * Crop an exact pixel rectangle from a PNG buffer.
 *
 * @param {Buffer | Uint8Array} input
 * @param {{ x: number, y: number, width: number, height: number }} rect
 * @returns {Buffer}
 */
export function cropPng(input, rect) {
  if (!rect || typeof rect !== "object") {
    throw new TypeError("Crop rectangle { x, y, width, height } is required.");
  }
  const x = assertNonNegativeInt(rect.x, "Crop x");
  const y = assertNonNegativeInt(rect.y, "Crop y");
  const width = assertDimension(rect.width, "Crop width");
  const height = assertDimension(rect.height, "Crop height");

  const src = decodePng(input);
  if (x > src.width - width || y > src.height - height) {
    throw new RangeError(
      `Crop bounds (${x}, ${y}, ${width}x${height}) exceed image size (${src.width}x${src.height}).`,
    );
  }
  return PNG.sync.write(copyRegion(src, x, y, width, height));
}

/**
 * Resize a PNG by a whole-pixel step using nearest-neighbor sampling (zero blur).
 * Accepts integer upscales (1, 2, 3, 4, ...) or reciprocal downscales (1/2, 1/3, 1/4, ...).
 * Downscaling samples the top-left pixel of each N x N block, so upscaling by N then
 * downscaling by 1/N is an exact round-trip.
 *
 * @param {Buffer | Uint8Array} input
 * @param {{ scale: number }} options
 * @returns {Buffer}
 */
export function resizePng(input, options) {
  if (!options || typeof options !== "object") {
    throw new TypeError("Resize options { scale } are required.");
  }
  const { mode, factor } = parseWholePixelScale(options.scale);
  const src = decodePng(input);

  if (mode === "up") {
    if (src.width > Math.floor(MAX_DIMENSION / factor) || src.height > Math.floor(MAX_DIMENSION / factor)) {
      throw new RangeError(
        `Resized dimensions (${src.width * factor}x${src.height * factor}) exceed ${MAX_DIMENSION} px limit.`,
      );
    }
    const outW = src.width * factor;
    const outH = src.height * factor;
    if (factor === 1) {
      return PNG.sync.write(copyRegion(src, 0, 0, src.width, src.height));
    }
    const out = new PNG({ width: outW, height: outH });
    const srcData = src.data;
    const outData = out.data;
    for (let sy = 0; sy < src.height; sy++) {
      const dstRowStartY = sy * factor;
      for (let sx = 0; sx < src.width; sx++) {
        const sOff = (sy * src.width + sx) * 4;
        const r = srcData[sOff];
        const g = srcData[sOff + 1];
        const b = srcData[sOff + 2];
        const a = srcData[sOff + 3];
        const dstColStartX = sx * factor;
        for (let ky = 0; ky < factor; ky++) {
          let dOff = ((dstRowStartY + ky) * outW + dstColStartX) * 4;
          for (let kx = 0; kx < factor; kx++) {
            outData[dOff] = r;
            outData[dOff + 1] = g;
            outData[dOff + 2] = b;
            outData[dOff + 3] = a;
            dOff += 4;
          }
        }
      }
    }
    return PNG.sync.write(out);
  }

  const outW = Math.floor(src.width / factor);
  const outH = Math.floor(src.height / factor);
  if (outW < 1 || outH < 1) {
    throw new RangeError(
      `Downscale factor 1/${factor} produces empty output for ${src.width}x${src.height} image.`,
    );
  }
  const out = new PNG({ width: outW, height: outH });
  const srcData = src.data;
  const outData = out.data;
  for (let dy = 0; dy < outH; dy++) {
    const sy = dy * factor;
    for (let dx = 0; dx < outW; dx++) {
      const sx = dx * factor;
      const sOff = (sy * src.width + sx) * 4;
      const dOff = (dy * outW + dx) * 4;
      outData[dOff] = srcData[sOff];
      outData[dOff + 1] = srcData[sOff + 1];
      outData[dOff + 2] = srcData[sOff + 2];
      outData[dOff + 3] = srcData[sOff + 3];
    }
  }
  return PNG.sync.write(out);
}

/**
 * Remove a flat background color from a PNG using max-channel (Chebyshev) tolerance.
 * Matching pixels are cleared to RGBA [0, 0, 0, 0].
 * When `edgeFlood` is true (default), only 4-connected pixels reachable from the image
 * border are removed, keeping interior pixels of the same color intact.
 *
 * @param {Buffer | Uint8Array} input
 * @param {{ color?: string | { r: number, g: number, b: number }, tolerance?: number, edgeFlood?: boolean }} [options]
 * @returns {Buffer}
 */
export function cutoutBackgroundPng(input, options = {}) {
  if (!options || typeof options !== "object") {
    throw new TypeError("Cutout options must be an object.");
  }
  const target = parseColor(options.color);
  const tolerance = options.tolerance === undefined ? 0 : options.tolerance;
  if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance < 0 || tolerance > 255) {
    throw new RangeError(`Tolerance must be a number between 0 and 255 (got ${tolerance}).`);
  }
  const edgeFlood = options.edgeFlood === undefined ? true : options.edgeFlood;
  if (typeof edgeFlood !== "boolean") {
    throw new TypeError("edgeFlood must be a boolean.");
  }

  const img = decodePng(input);
  const { width, height, data } = img;

  if (!edgeFlood) {
    for (let off = 0; off < data.length; off += 4) {
      if (data[off + 3] !== 0 && matchesColor(data, off, target, tolerance)) {
        data[off] = 0;
        data[off + 1] = 0;
        data[off + 2] = 0;
        data[off + 3] = 0;
      }
    }
    return PNG.sync.write(img);
  }

  const total = width * height;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const enqueue = (idx) => {
    if (visited[idx]) return;
    visited[idx] = 1;
    const off = idx * 4;
    if (data[off + 3] === 0) return;
    if (!matchesColor(data, off, target, tolerance)) return;
    queue[tail++] = idx;
  };

  for (let x = 0; x < width; x++) {
    enqueue(x);
    if (height > 1) enqueue((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    enqueue(y * width);
    if (width > 1) enqueue(y * width + (width - 1));
  }

  while (head < tail) {
    const idx = queue[head++];
    const off = idx * 4;
    data[off] = 0;
    data[off + 1] = 0;
    data[off + 2] = 0;
    data[off + 3] = 0;

    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) enqueue(idx - 1);
    if (x + 1 < width) enqueue(idx + 1);
    if (y > 0) enqueue(idx - width);
    if (y + 1 < height) enqueue(idx + width);
  }

  return PNG.sync.write(img);
}

/**
 * Slice a uniform sprite sheet PNG into individual cell PNG buffers in row-major order.
 * Provide either `{ cellWidth, cellHeight }` or `{ cols, rows }`.
 *
 * @param {Buffer | Uint8Array} input
 * @param {{ cellWidth?: number, cellHeight?: number, cols?: number, rows?: number, skipEmpty?: boolean }} options
 * @returns {Array<{ index: number, row: number, col: number, x: number, y: number, width: number, height: number, data: Buffer }>}
 */
export function sliceSpriteSheetPng(input, options) {
  if (!options || typeof options !== "object") {
    throw new TypeError("Slice options are required.");
  }
  const hasCellSize = options.cellWidth !== undefined || options.cellHeight !== undefined;
  const hasGrid = options.cols !== undefined || options.rows !== undefined;
  if (hasCellSize === hasGrid) {
    throw new RangeError("Specify either { cellWidth, cellHeight } or { cols, rows }.");
  }
  const skipEmpty = options.skipEmpty === undefined ? false : options.skipEmpty;
  if (typeof skipEmpty !== "boolean") {
    throw new TypeError("skipEmpty must be a boolean.");
  }

  let cols;
  let rows;
  let cellWidth;
  let cellHeight;

  if (hasCellSize) {
    cellWidth = assertDimension(options.cellWidth, "cellWidth");
    cellHeight = assertDimension(options.cellHeight, "cellHeight");
  } else {
    cols = assertDimension(options.cols, "cols");
    rows = assertDimension(options.rows, "rows");
  }

  const src = decodePng(input);

  if (hasCellSize) {
    if (src.width % cellWidth !== 0 || src.height % cellHeight !== 0) {
      throw new RangeError(
        `Cell size ${cellWidth}x${cellHeight} does not evenly divide ${src.width}x${src.height} sheet.`,
      );
    }
    cols = src.width / cellWidth;
    rows = src.height / cellHeight;
  } else {
    if (src.width % cols !== 0 || src.height % rows !== 0) {
      throw new RangeError(
        `Grid ${cols}x${rows} does not evenly divide ${src.width}x${src.height} sheet.`,
      );
    }
    cellWidth = src.width / cols;
    cellHeight = src.height / rows;
  }

  const slices = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const index = row * cols + col;
      const x = col * cellWidth;
      const y = row * cellHeight;
      if (skipEmpty && isRegionEmpty(src, x, y, cellWidth, cellHeight)) {
        continue;
      }
      const data = PNG.sync.write(copyRegion(src, x, y, cellWidth, cellHeight));
      slices.push({
        index,
        row,
        col,
        x,
        y,
        width: cellWidth,
        height: cellHeight,
        data,
      });
    }
  }
  return slices;
}
