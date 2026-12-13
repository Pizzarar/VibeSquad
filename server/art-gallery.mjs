import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export const MAX_ART_SPRITES = 3;
const MAX_WIDTH = 1024;
const MAX_PIXELS = 16 * 1024 * 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024;

async function readSprite(file, PNG) {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error("expected a regular PNG file up to 64 MiB");
    const data = await readFile(file);
    if (data.length < 33 || data.toString("ascii", 12, 16) !== "IHDR") throw new Error("missing PNG header");
    const width = data.readUInt32BE(16);
    const height = data.readUInt32BE(20);
    if (!width || !height || width * height > MAX_PIXELS) throw new Error("invalid dimensions or more than 16 Mi pixels");
    return PNG.sync.read(data);
  } catch (err) {
    throw new Error(`Cannot read sprite "${file}": ${err.message}`, { cause: err });
  }
}

/** Compose a transparent, horizontal gallery with nearest-neighbor sampling. */
export async function renderArtGallery({ unit, sprites, out, outDir, cwd = process.cwd(), createOutputDir = false } = {}) {
  if (!Array.isArray(sprites) || !sprites.length || sprites.length > MAX_ART_SPRITES) {
    throw new Error(`Art gallery requires 1–${MAX_ART_SPRITES} sprite PNGs. Split larger sets into batches of ≤${MAX_ART_SPRITES}.`);
  }
  if (sprites.some((file) => typeof file !== "string" || !file.trim())) throw new Error("Each sprite must be a PNG file path.");
  if (typeof unit !== "string" || !/^[a-z0-9][a-z0-9._-]*$/i.test(unit)) {
    throw new Error("Art gallery needs a unit name using letters, digits, dots, underscores or hyphens, starting with a letter or digit.");
  }
  if (out !== undefined && outDir !== undefined) throw new Error("Choose either --out or --out-dir.");
  const output = out === undefined
    ? path.resolve(cwd, outDir ?? ".", `gallery-${unit}.png`)
    : path.resolve(cwd, out);
  const files = await Promise.all(sprites.map((file) => realpath(path.resolve(cwd, file))));

  const { PNG } = (await import("pngjs")).default;
  const images = await Promise.all(files.map((file) => readSprite(file, PNG)));
  const totalWidth = images.reduce((sum, image) => sum + image.width, 0);
  const scale = Math.min(2, MAX_WIDTH / totalWidth);
  let width = 0;
  const tiles = images.map((image, i) => {
    const remaining = MAX_WIDTH - width - (images.length - i - 1);
    const tile = {
      image, x: width,
      width: Math.min(remaining, Math.max(1, Math.round(image.width * scale))),
      height: Math.max(1, Math.round(image.height * scale)),
    };
    width += tile.width;
    return tile;
  });
  const height = Math.max(...tiles.map((tile) => tile.height));
  if (width * height > MAX_PIXELS) throw new Error("Art gallery exceeds 16 Mi pixels.");
  const data = Buffer.alloc(width * height * 4);
  for (const tile of tiles) {
    const { image } = tile;
    for (let y = 0; y < tile.height; y++) {
      const srcY = Math.floor(y * image.height / tile.height);
      for (let x = 0; x < tile.width; x++) {
        const srcX = Math.floor(x * image.width / tile.width);
        const src = (srcY * image.width + srcX) * 4;
        image.data.copy(data, (y * width + tile.x + x) * 4, src, src + 4);
      }
    }
  }

  const png = PNG.sync.write({ width, height, data });
  if (createOutputDir) await mkdir(path.dirname(output), { recursive: true });
  const outputDir = await realpath(path.dirname(output));
  if (files.includes(path.join(outputDir, path.basename(output)))) {
    throw new Error("The gallery output must be separate from its input sprites.");
  }
  const temp = path.join(outputDir, `.gallery-${randomUUID()}.tmp`);
  try {
    await writeFile(temp, png, { flag: "wx" });
    await rename(temp, output);
  } finally {
    await rm(temp, { force: true });
  }
  return { path: output, width, height };
}
