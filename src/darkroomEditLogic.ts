import type { MediaAsset, Point, Size } from "./darkroomLogic.ts";

export const MAX_EDIT_DIMENSION = 8192;
export const MAX_SLICES = 256;
export const MAX_GRID_CELLS = 4096;
export const DEFAULT_CUTOUT_COLOR = "#ff00ff";
export const SCALE_EPSILON = 1e-9;

export const WHOLE_PIXEL_SCALES = [
  { scale: 0.25, label: "1/4×" },
  { scale: 1 / 3, label: "1/3×" },
  { scale: 0.5, label: "1/2×" },
  { scale: 2, label: "2×" },
  { scale: 3, label: "3×" },
  { scale: 4, label: "4×" },
] as const;

export type EditToolMode = "crop" | "resize" | "cutout" | "slice";
export type CropRect = { x: number; y: number; width: number; height: number };
export type CropHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "move";
export type RgbColor = { r: number; g: number; b: number };
export type CutoutOptions = { color: string; tolerance: number; edgeFlood: boolean };
export type GridSpec =
  | { mode: "grid"; cols: number; rows: number }
  | { mode: "cell"; cellWidth: number; cellHeight: number };

export type WholePixelResizeResult = {
  valid: boolean;
  scale?: number;
  label?: string;
  outWidth: number;
  outHeight: number;
  exact: boolean;
  nearestScale?: number;
  nearestLabel?: string;
  nearestWidth?: number;
  nearestHeight?: number;
  error?: string;
};

export type SliceGridResult = {
  valid: boolean;
  cols: number;
  rows: number;
  cellWidth: number;
  cellHeight: number;
  cellCount: number;
  linesX: number[];
  linesY: number[];
  error?: string;
};

export type EditTakeResponse = {
  source: "generated";
  path: string;
  lane: string;
  unit: string;
  file: string;
  name: string;
  size: number;
  width: number;
  height: number;
  index?: number;
  row?: number;
  col?: number;
  parentTake: string;
  editOp: Record<string, unknown>;
  ts: string;
  verdict: string;
};

const clampInt = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, Math.round(Number.isFinite(value) ? value : min)));

export function isPngPath(path: string): boolean {
  return /\.png$/i.test(path.trim());
}

export function fullCropRect(image: Size): CropRect {
  return {
    x: 0,
    y: 0,
    width: Math.max(1, Math.round(image.width)),
    height: Math.max(1, Math.round(image.height)),
  };
}

/** Clamps a crop rectangle to whole-pixel coordinates strictly inside image bounds. */
export function clampCropRect(rect: CropRect, image: Size): CropRect {
  const imgW = Math.max(1, Math.round(image.width));
  const imgH = Math.max(1, Math.round(image.height));
  const x = clampInt(rect.x, 0, imgW - 1);
  const y = clampInt(rect.y, 0, imgH - 1);
  const width = clampInt(rect.width, 1, imgW - x);
  const height = clampInt(rect.height, 1, imgH - y);
  return { x, y, width, height };
}

/** Updates a crop rectangle when dragging any corner/edge handle or moving the box. */
export function resizeCropHandle(
  startRect: CropRect,
  handle: CropHandle,
  delta: Point,
  image: Size,
): CropRect {
  const imgW = Math.max(1, Math.round(image.width));
  const imgH = Math.max(1, Math.round(image.height));
  const dx = Math.round(delta.x);
  const dy = Math.round(delta.y);

  if (handle === "move") {
    const x = clampInt(startRect.x + dx, 0, imgW - startRect.width);
    const y = clampInt(startRect.y + dy, 0, imgH - startRect.height);
    return { x, y, width: startRect.width, height: startRect.height };
  }

  let left = startRect.x;
  let top = startRect.y;
  let right = startRect.x + startRect.width;
  let bottom = startRect.y + startRect.height;

  if (handle.includes("w")) left = clampInt(left + dx, 0, right - 1);
  if (handle.includes("e")) right = clampInt(right + dx, left + 1, imgW);
  if (handle.includes("n")) top = clampInt(top + dy, 0, bottom - 1);
  if (handle.includes("s")) bottom = clampInt(bottom + dy, top + 1, imgH);

  return clampCropRect({ x: left, y: top, width: right - left, height: bottom - top }, image);
}

/** Builds a clamped crop rectangle from two natural-image pointer positions. */
export function cropRectFromPoints(a: Point, b: Point, image: Size): CropRect {
  const imgW = Math.max(1, Math.round(image.width));
  const imgH = Math.max(1, Math.round(image.height));
  const x1 = clampInt(Math.min(a.x, b.x), 0, imgW - 1);
  const y1 = clampInt(Math.min(a.y, b.y), 0, imgH - 1);
  const x2 = clampInt(Math.max(a.x, b.x), x1 + 1, imgW);
  const y2 = clampInt(Math.max(a.y, b.y), y1 + 1, imgH);
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

export function formatWholePixelScale(scale: number): string {
  if (!Number.isFinite(scale) || scale <= 0) return "";
  if (scale >= 1 && Math.abs(scale - Math.round(scale)) <= SCALE_EPSILON) {
    return `${Math.round(scale)}×`;
  }
  const divisor = Math.round(1 / scale);
  if (divisor >= 2 && Math.abs(scale - 1 / divisor) <= SCALE_EPSILON) {
    return `1/${divisor}×`;
  }
  return `${Number(scale.toFixed(2))}×`;
}

export function isScaleWithinBounds(image: Size, scale: number): boolean {
  if (!Number.isFinite(scale) || scale <= 0) return false;
  if (scale >= 1) {
    if (!Number.isInteger(scale)) return false;
    return image.width * scale <= MAX_EDIT_DIMENSION && image.height * scale <= MAX_EDIT_DIMENSION;
  }
  const divisor = Math.round(1 / scale);
  if (divisor < 2 || Math.abs(scale - 1 / divisor) > SCALE_EPSILON) return false;
  const outW = Math.floor(image.width / divisor);
  const outH = Math.floor(image.height / divisor);
  return outW >= 1 && outH >= 1;
}

export function dimensionsForScale(image: Size, scale: number): Size {
  if (scale >= 1) {
    const factor = Math.round(scale);
    return { width: image.width * factor, height: image.height * factor };
  }
  const divisor = Math.round(1 / scale);
  return {
    width: Math.max(1, Math.floor(image.width / divisor)),
    height: Math.max(1, Math.floor(image.height / divisor)),
  };
}

function findNearestWholePixelScale(image: Size, ratio: number): number | undefined {
  const candidates: number[] = [];
  for (let n = 1; n <= 16; n++) {
    if (isScaleWithinBounds(image, n)) candidates.push(n);
  }
  for (let d = 2; d <= 16; d++) {
    const s = 1 / d;
    if (isScaleWithinBounds(image, s)) candidates.push(s);
  }
  if (!candidates.length) return undefined;
  let best = candidates[0];
  let bestDist = Math.abs(Math.log(ratio / best));
  for (let i = 1; i < candidates.length; i++) {
    const dist = Math.abs(Math.log(ratio / candidates[i]));
    if (dist < bestDist) {
      best = candidates[i];
      bestDist = dist;
    }
  }
  return best;
}

/** Validates target W×H dimensions against the server's whole-pixel step contract. */
export function computeWholePixelResize(image: Size, targetW: number, targetH: number): WholePixelResizeResult {
  const outWidth = Math.round(targetW);
  const outHeight = Math.round(targetH);
  if (!Number.isFinite(outWidth) || !Number.isFinite(outHeight) || outWidth < 1 || outHeight < 1) {
    return { valid: false, outWidth: Math.max(1, outWidth || 0), outHeight: Math.max(1, outHeight || 0), exact: false, error: "Width and height must be at least 1 px." };
  }
  if (outWidth > MAX_EDIT_DIMENSION || outHeight > MAX_EDIT_DIMENSION) {
    return { valid: false, outWidth, outHeight, exact: false, error: `Dimensions cannot exceed ${MAX_EDIT_DIMENSION} px.` };
  }

  const ratioX = outWidth / image.width;
  const ratioY = outHeight / image.height;
  const nearestScale = findNearestWholePixelScale(image, Math.sqrt(ratioX * ratioY));
  const nearestDims = nearestScale ? dimensionsForScale(image, nearestScale) : undefined;
  const suggest = nearestScale && nearestDims
    ? { nearestScale, nearestLabel: formatWholePixelScale(nearestScale), nearestWidth: nearestDims.width, nearestHeight: nearestDims.height }
    : {};

  // Check exact integer upscale
  if (outWidth >= image.width && outHeight >= image.height) {
    const factorX = outWidth / image.width;
    const factorY = outHeight / image.height;
    if (Number.isInteger(factorX) && factorX === factorY) {
      return {
        valid: true,
        scale: factorX,
        label: formatWholePixelScale(factorX),
        outWidth,
        outHeight,
        exact: true,
      };
    }
  }

  // Check exact reciprocal downscale (matches server Math.floor(dim / divisor))
  if (outWidth < image.width && outHeight < image.height) {
    const divX = Math.floor(image.width / outWidth);
    const divY = Math.floor(image.height / outHeight);
    if (divX >= 2 && divX === divY && Math.floor(image.width / divX) === outWidth && Math.floor(image.height / divX) === outHeight) {
      const scale = 1 / divX;
      return {
        valid: true,
        scale,
        label: formatWholePixelScale(scale),
        outWidth,
        outHeight,
        exact: true,
      };
    }
  }

  return {
    valid: false,
    outWidth,
    outHeight,
    exact: false,
    ...suggest,
    error: suggest.nearestLabel
      ? `Server edits save crisp whole-pixel steps. Nearest step: ${suggest.nearestLabel} (${suggest.nearestWidth}×${suggest.nearestHeight}).`
      : "Server edits save crisp whole-pixel steps (1/4×, 1/2×, 2×, 3×, 4×…).",
  };
}

export function computeResizeForDimension(
  image: Size,
  axis: "width" | "height",
  value: number,
  lockAspect: boolean,
  current: Size,
): Size {
  const safeVal = Math.max(1, Math.min(MAX_EDIT_DIMENSION, Math.round(Number.isFinite(value) ? value : 1)));
  if (!lockAspect || image.width <= 0 || image.height <= 0) {
    return axis === "width"
      ? { width: safeVal, height: current.height }
      : { width: current.width, height: safeVal };
  }
  if (axis === "width") {
    const height = Math.max(1, Math.min(MAX_EDIT_DIMENSION, Math.round((safeVal * image.height) / image.width)));
    return { width: safeVal, height };
  }
  const width = Math.max(1, Math.min(MAX_EDIT_DIMENSION, Math.round((safeVal * image.width) / image.height)));
  return { width, height: safeVal };
}

export function parseHexColor(color: string): RgbColor | null {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!match) return null;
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

export function rgbToHex(r: number, g: number, b: number): string {
  const byte = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

export function normalizeHexColor(color: string): string | null {
  const rgb = parseHexColor(color);
  return rgb ? rgbToHex(rgb.r, rgb.g, rgb.b) : null;
}

export function matchesCutoutColor(
  r: number,
  g: number,
  b: number,
  target: RgbColor,
  tolerance: number,
): boolean {
  return (
    Math.abs(r - target.r) <= tolerance &&
    Math.abs(g - target.g) <= tolerance &&
    Math.abs(b - target.b) <= tolerance
  );
}

/**
 * Clears matching pixels to RGBA [0,0,0,0] using the same Chebyshev tolerance
 * and optional 4-connected border flood-fill algorithm as server/darkroom-image-ops.mjs.
 */
export function applyCutoutToImageData(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  options: CutoutOptions,
): number {
  const target = parseHexColor(options.color);
  if (!target || width < 1 || height < 1) return 0;
  const tolerance = Math.max(0, Math.min(255, Number.isFinite(options.tolerance) ? options.tolerance : 0));
  let removed = 0;

  if (!options.edgeFlood) {
    for (let off = 0; off < data.length; off += 4) {
      if (data[off + 3] !== 0 && matchesCutoutColor(data[off], data[off + 1], data[off + 2], target, tolerance)) {
        data[off] = 0;
        data[off + 1] = 0;
        data[off + 2] = 0;
        data[off + 3] = 0;
        removed += 1;
      }
    }
    return removed;
  }

  const total = width * height;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const enqueue = (idx: number) => {
    if (visited[idx]) return;
    visited[idx] = 1;
    const off = idx * 4;
    if (data[off + 3] === 0) return;
    if (!matchesCutoutColor(data[off], data[off + 1], data[off + 2], target, tolerance)) return;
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
    removed += 1;

    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) enqueue(idx - 1);
    if (x + 1 < width) enqueue(idx + 1);
    if (y > 0) enqueue(idx - width);
    if (y + 1 < height) enqueue(idx + width);
  }

  return removed;
}

/** Validates sprite-sheet grid specs and computes overlay line positions matching server rules. */
export function computeSliceGrid(image: Size, spec: GridSpec, skipEmpty = false): SliceGridResult {
  const empty = { cols: 0, rows: 0, cellWidth: 0, cellHeight: 0, cellCount: 0, linesX: [] as number[], linesY: [] as number[] };
  if (image.width < 1 || image.height < 1) {
    return { valid: false, ...empty, error: "Image dimensions are invalid." };
  }

  let cols: number;
  let rows: number;
  let cellWidth: number;
  let cellHeight: number;

  if (spec.mode === "grid") {
    cols = Math.round(spec.cols);
    rows = Math.round(spec.rows);
    if (!Number.isInteger(cols) || cols < 1 || cols > MAX_EDIT_DIMENSION
      || !Number.isInteger(rows) || rows < 1 || rows > MAX_EDIT_DIMENSION) {
      return { valid: false, ...empty, error: `Cols and rows must be integers between 1 and ${MAX_EDIT_DIMENSION}.` };
    }
    if (image.width % cols !== 0 || image.height % rows !== 0) {
      return {
        valid: false,
        cols,
        rows,
        cellWidth: image.width / cols,
        cellHeight: image.height / rows,
        cellCount: cols * rows,
        linesX: Array.from({ length: cols - 1 }, (_, i) => ((i + 1) * image.width) / cols),
        linesY: Array.from({ length: rows - 1 }, (_, i) => ((i + 1) * image.height) / rows),
        error: `Grid ${cols}×${rows} does not evenly divide ${image.width}×${image.height} px.`,
      };
    }
    cellWidth = image.width / cols;
    cellHeight = image.height / rows;
  } else {
    cellWidth = Math.round(spec.cellWidth);
    cellHeight = Math.round(spec.cellHeight);
    if (!Number.isInteger(cellWidth) || cellWidth < 1 || cellWidth > MAX_EDIT_DIMENSION
      || !Number.isInteger(cellHeight) || cellHeight < 1 || cellHeight > MAX_EDIT_DIMENSION) {
      return { valid: false, ...empty, error: `Cell size must be integers between 1 and ${MAX_EDIT_DIMENSION}.` };
    }
    if (image.width % cellWidth !== 0 || image.height % cellHeight !== 0) {
      return {
        valid: false,
        cols: Math.floor(image.width / cellWidth),
        rows: Math.floor(image.height / cellHeight),
        cellWidth,
        cellHeight,
        cellCount: Math.floor(image.width / cellWidth) * Math.floor(image.height / cellHeight),
        linesX: [],
        linesY: [],
        error: `Cell ${cellWidth}×${cellHeight} does not evenly divide ${image.width}×${image.height} px.`,
      };
    }
    cols = image.width / cellWidth;
    rows = image.height / cellHeight;
  }

  const cellCount = cols * rows;
  const linesX = Array.from({ length: cols - 1 }, (_, i) => (i + 1) * cellWidth);
  const linesY = Array.from({ length: rows - 1 }, (_, i) => (i + 1) * cellHeight);

  if (cellCount > MAX_GRID_CELLS) {
    return { valid: false, cols, rows, cellWidth, cellHeight, cellCount, linesX, linesY, error: `Too many grid cells (${cellCount}; max ${MAX_GRID_CELLS}).` };
  }
  if (!skipEmpty && cellCount > MAX_SLICES) {
    return { valid: false, cols, rows, cellWidth, cellHeight, cellCount, linesX, linesY, error: `Would create ${cellCount} slices (max ${MAX_SLICES}). Enable "Skip empty cells" or use fewer slices.` };
  }

  return { valid: true, cols, rows, cellWidth, cellHeight, cellCount, linesX, linesY };
}

/** Browser canvas bridge: converts a loaded non-PNG image element into a PNG data URL. */
export function convertImageToPngDataUrl(img: HTMLImageElement): string {
  const width = img.naturalWidth;
  const height = img.naturalHeight;
  if (width < 1 || height < 1) throw new Error("Load the image before converting to PNG.");
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas rendering is unavailable.");
  ctx.drawImage(img, 0, 0, width, height);
  try {
    const url = canvas.toDataURL("image/png");
    if (!url.startsWith("data:image/png;base64,")) {
      throw new Error("Canvas could not encode this image as PNG.");
    }
    return url;
  } catch (error) {
    if (error instanceof DOMException && error.name === "SecurityError") {
      throw new Error("Image origin does not allow canvas PNG export.", { cause: error });
    }
    throw error;
  }
}

/** Samples a single pixel from an HTMLImageElement in natural coordinates, returning #rrggbb. */
export function sampleImagePixelHex(img: HTMLImageElement, x: number, y: number): string {
  const width = img.naturalWidth;
  const height = img.naturalHeight;
  if (width < 1 || height < 1) throw new Error("Image is not loaded yet.");
  const px = clampInt(Math.floor(x), 0, width - 1);
  const py = clampInt(Math.floor(y), 0, height - 1);
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas rendering is unavailable.");
  ctx.drawImage(img, px, py, 1, 1, 0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return rgbToHex(r, g, b);
}

/** Renders a live cutout preview directly onto a target canvas using natural image dimensions. */
export function renderCutoutPreviewCanvas(
  img: HTMLImageElement,
  canvas: HTMLCanvasElement,
  options: CutoutOptions,
): number {
  const width = img.naturalWidth;
  const height = img.naturalHeight;
  if (width < 1 || height < 1) return 0;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return 0;
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);
  const imageData = ctx.getImageData(0, 0, width, height);
  const removed = applyCutoutToImageData(imageData.data, width, height, options);
  ctx.putImageData(imageData, 0, 0);
  return removed;
}

export function projectNameFromCwd(cwd: string): string {
  return cwd.replaceAll("\\", "/").replace(/\/+$/, "").split("/").pop() ?? "";
}

export function mapServerTakeToAsset(take: EditTakeResponse): MediaAsset {
  const split = take.path.lastIndexOf("/");
  return {
    path: take.path,
    name: take.name,
    folder: split >= 0 ? take.path.slice(0, split) : "",
    kind: "image",
    size: take.size,
    manifest: {
      source: "generated",
      path: take.path,
      name: take.name,
      ext: "png",
      size: take.size,
      modifiedAt: take.ts,
      lane: take.lane,
      unit: take.unit,
      file: take.file,
      verdict: take.verdict || "NEEDS_REVIEW",
      ts: take.ts,
    },
  };
}

export type DarkroomEditRequest =
  | { cwd: string; source: string; path: string; op: "crop"; params: CropRect }
  | { cwd: string; source: string; path: string; op: "resize"; params: { scale: number } }
  | { cwd: string; source: string; path: string; op: "cutout"; params: CutoutOptions };

export type DarkroomSliceRequest = {
  cwd: string;
  source: string;
  path: string;
  params: { cols?: number; rows?: number; cellWidth?: number; cellHeight?: number; skipEmpty: boolean };
};

export async function submitDarkroomEdit(request: DarkroomEditRequest): Promise<EditTakeResponse> {
  const project = projectNameFromCwd(request.cwd);
  const response = await fetch("/__vibesquad/darkroom/edit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      project,
      cwd: request.cwd,
      source: request.source,
      path: request.path,
      op: request.op,
      params: request.params,
    }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok || !result?.take) {
    const msg = result?.error === "owner-only"
      ? "Only your own device can edit pictures."
      : typeof result?.error === "string" && result.error
        ? result.error
        : "Could not save edited picture.";
    throw new Error(msg);
  }
  return result.take as EditTakeResponse;
}

export async function submitDarkroomSlice(request: DarkroomSliceRequest): Promise<EditTakeResponse[]> {
  const project = projectNameFromCwd(request.cwd);
  const response = await fetch("/__vibesquad/darkroom/slice", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      project,
      cwd: request.cwd,
      source: request.source,
      path: request.path,
      params: request.params,
    }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok || !Array.isArray(result?.takes)) {
    const msg = result?.error === "owner-only"
      ? "Only your own device can slice pictures."
      : typeof result?.error === "string" && result.error
        ? result.error
        : "Could not slice sprite sheet.";
    throw new Error(msg);
  }
  return result.takes as EditTakeResponse[];
}
