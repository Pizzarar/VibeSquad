import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { extname, join, posix } from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import {
  commitJson, confinedStat, darkroomHome, manifestFor, mutationRoot, openFile,
  resetDarkroomCache, safeMedia, safeProject, safeSegment, sourceRoot, stageJson,
} from "./darkroom-assets.mjs";
import {
  cropPng, cutoutBackgroundPng, inspectPngHeader, MAX_DIMENSION, resizePng, sliceSpriteSheetPng,
} from "./darkroom-image-ops.mjs";
import { confineReq } from "./file-search.mjs";

export const MAX_INPUT_BYTES = 32 * 1024 * 1024;
export const MAX_SLICES = 256;
export const MAX_GRID_CELLS = 4096;
export const MAX_TOTAL_OUTPUT_BYTES = 64 * 1024 * 1024;
export const WORKER_TIMEOUT_MS = 30_000;
export const MAX_CONCURRENT_WORKERS = 2;
export const MAX_PROJECT_QUEUE_DEPTH = 4;

const EDIT_OPS = new Set(["crop", "resize", "cutout"]);
const ALLOWED_SOURCES = new Set(["project", "generated", "scratch", "repo-scratch"]);
const MAX_VERSION_ATTEMPTS = 10_000;
const MAX_BATCH_ATTEMPTS = 1_000;

class DarkroomEditError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function failEdit(status, message) {
  throw new DarkroomEditError(status, message);
}

// One active pixel job at a time per project (also serializes manifest updates),
// with a bounded per-project queue depth and a small process-wide worker limit.
const projectQueues = new Map();
const projectQueueDepth = new Map();
let activeWorkers = 0;
const workerWaiters = [];

function runPerProject(key, task, maxDepth = MAX_PROJECT_QUEUE_DEPTH) {
  const depth = projectQueueDepth.get(key) ?? 0;
  if (depth >= maxDepth) {
    return Promise.reject(
      new DarkroomEditError(429, "Too many Darkroom image edits are queued for this project. Try again in a moment."),
    );
  }
  projectQueueDepth.set(key, depth + 1);
  const prev = projectQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    try {
      return await task();
    } finally {
      const remaining = (projectQueueDepth.get(key) ?? 1) - 1;
      if (remaining <= 0) projectQueueDepth.delete(key);
      else projectQueueDepth.set(key, remaining);
    }
  });
  const clearTail = () => {
    if (projectQueues.get(key) === tail) projectQueues.delete(key);
  };
  const tail = next.then(clearTail, clearTail);
  projectQueues.set(key, tail);
  return next;
}

function acquireWorkerSlot(limit = MAX_CONCURRENT_WORKERS) {
  if (activeWorkers < limit) {
    activeWorkers += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    workerWaiters.push({ limit, resolve });
  });
}

function releaseWorkerSlot() {
  activeWorkers = Math.max(0, activeWorkers - 1);
  for (let i = 0; i < workerWaiters.length; i++) {
    if (activeWorkers < workerWaiters[i].limit) {
      const [waiter] = workerWaiters.splice(i, 1);
      activeWorkers += 1;
      waiter.resolve();
      return;
    }
  }
}

export function getDarkroomQueueStats() {
  return {
    activeWorkers,
    waitingWorkers: workerWaiters.length,
    queuedProjects: projectQueueDepth.size,
  };
}

function formatByteCap(bytes) {
  return bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MiB` : `${bytes} bytes`;
}

function safeUnitSegment(value) {
  return safeSegment(value) && !value.startsWith(".") && !value.includes("..") && value === value.trim();
}

function resolveSourceRoot(home, cwd, project, source) {
  if (source === "project") return cwd;
  if (source === "generated") return sourceRoot([home, "generated", project]);
  if (source === "scratch") return sourceRoot([home, "scratch", project]);
  if (source === "repo-scratch") return sourceRoot([cwd, "scratch"]);
  return null;
}

function readConfinedSource(root, path, maxInputBytes) {
  let opened;
  try {
    opened = openFile(root, path);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      failEdit(404, "Source asset not found.");
    }
    failEdit(403, "Source asset is not accessible.");
  }
  if (!opened) failEdit(403, "Source asset is not allowed.");
  try {
    if (opened.stat.size > maxInputBytes) {
      failEdit(413, `Source image exceeds maximum input size (${formatByteCap(maxInputBytes)}).`);
    }
    if (opened.stat.size === 0) {
      failEdit(400, "Source image is empty.");
    }
    return readFileSync(opened.fd);
  } finally {
    closeSync(opened.fd);
  }
}

function resolveOutputTarget(source, path, body) {
  const parts = path.split("/");
  if (source === "generated" && parts.length >= 3) {
    const [lane, unit, ...rest] = parts;
    if (safeUnitSegment(lane) && safeUnitSegment(unit)) {
      return {
        lane,
        unit,
        subdir: rest.slice(0, -1).join("/"),
        fileName: rest[rest.length - 1],
        sourceUnitFile: rest.join("/"),
      };
    }
  }
  const lane = body?.lane !== undefined ? body.lane : "darkroom";
  const unit = body?.unit !== undefined ? body.unit : "edits";
  if (!safeUnitSegment(lane) || !safeUnitSegment(unit)) {
    failEdit(400, "Invalid target lane or unit.");
  }
  return {
    lane,
    unit,
    subdir: "",
    fileName: parts[parts.length - 1],
    sourceUnitFile: null,
  };
}

function ensureOutputDir(home, project, lane, unit, subdir) {
  let generatedRoot;
  try {
    generatedRoot = mutationRoot(home, "generated", project, true);
  } catch {
    failEdit(403, "Generated output root is not accessible.");
  }
  const segments = [lane, unit, ...(subdir ? subdir.split("/") : [])];
  let current = generatedRoot;
  for (const segment of segments) {
    if (!safeSegment(segment)) failEdit(400, "Invalid output path segment.");
    const next = join(current, segment);
    if (!lstatSync(next, { throwIfNoEntry: false })) mkdirSync(next);
    if (!confinedStat(current, segment)?.isDirectory()) {
      failEdit(403, "Generated output directory is redirected or invalid.");
    }
    current = next;
  }
  return { generatedRoot, targetDir: current };
}

function stripExt(fileName) {
  const ext = extname(fileName);
  return ext ? fileName.slice(0, -ext.length) : fileName;
}

function parseVersionBase(fileName) {
  const rawBase = stripExt(fileName);
  const match = /_v(\d+)$/i.exec(rawBase);
  if (match) {
    return { stem: rawBase.slice(0, match.index), startVersion: Number(match[1]) + 1 };
  }
  return { stem: rawBase, startVersion: 2 };
}

function writeExclusiveFile(targetDir, fileName, data) {
  if (!safeSegment(fileName)) failEdit(400, "Invalid output file name.");
  const fullPath = join(targetDir, fileName);
  const fd = openSync(fullPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    if (!fstatSync(fd).isFile()) {
      throw new DarkroomEditError(403, "Output target is not a regular file.");
    }
    writeFileSync(fd, data);
  } catch (error) {
    try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(fullPath); } catch { /* ignore */ }
    throw error;
  }
  closeSync(fd);
  return fullPath;
}

function writeVersionedPng(targetDir, fileName, data) {
  const { stem, startVersion } = parseVersionBase(fileName);
  for (let attempt = 0; attempt < MAX_VERSION_ATTEMPTS; attempt++) {
    const version = startVersion + attempt;
    const candidate = `${stem}_v${version}.png`;
    try {
      const fullPath = writeExclusiveFile(targetDir, candidate, data);
      return { fileName: candidate, fullPath };
    } catch (error) {
      if (error.code === "EEXIST") continue;
      throw error;
    }
  }
  failEdit(409, "Could not allocate a unique version file name.");
}

function discardFiles(paths) {
  for (const filePath of paths) {
    try { unlinkSync(filePath); } catch { /* best effort */ }
  }
}

function writeSliceBatch(targetDir, baseName, slices, onBeforeWrite) {
  const padWidth = Math.max(2, String(slices.length).length);
  for (let batch = 1; batch <= MAX_BATCH_ATTEMPTS; batch++) {
    const written = [];
    try {
      for (let i = 0; i < slices.length; i++) {
        const idx = String(i + 1).padStart(padWidth, "0");
        const candidate = batch === 1
          ? `${baseName}_slice_${idx}.png`
          : `${baseName}_v${batch}_slice_${idx}.png`;
        if (onBeforeWrite) onBeforeWrite(i, candidate);
        const fullPath = writeExclusiveFile(targetDir, candidate, slices[i].data);
        written.push({ fileName: candidate, fullPath, slice: slices[i] });
      }
      return written;
    } catch (error) {
      discardFiles(written.map((item) => item.fullPath));
      if (error.code === "EEXIST") continue;
      throw error;
    }
  }
  failEdit(409, "Could not allocate unique slice file names.");
}

function inheritedFields(parentEntry) {
  if (!parentEntry) return {};
  const out = {};
  if (typeof parentEntry.kind === "string") out.kind = parentEntry.kind;
  if (typeof parentEntry.layer === "string") out.layer = parentEntry.layer;
  if (typeof parentEntry.anchorRef === "string") out.anchorRef = parentEntry.anchorRef;
  if (typeof parentEntry.palette === "string") out.palette = parentEntry.palette;
  if (Array.isArray(parentEntry.tags)) {
    const tags = parentEntry.tags.filter((tag) => typeof tag === "string");
    if (tags.length) out.tags = tags;
  }
  return out;
}

function appendManifestEntries(generatedRoot, lane, unit, sourceUnitFile, newEntries) {
  const dir = `${lane}/${unit}`;
  let manifest;
  try {
    manifest = manifestFor(generatedRoot, dir);
  } catch {
    failEdit(400, "Existing unit manifest is invalid or inaccessible.");
  }
  const data = manifest?.data ?? { lane, unit, entries: [] };
  const parentEntry = sourceUnitFile ? manifest?.entries.get(sourceUnitFile) : undefined;
  const inherited = inheritedFields(parentEntry);
  for (const entry of newEntries) {
    data.entries.push({ ...inherited, ...entry });
  }
  let staged;
  try {
    staged = stageJson(generatedRoot, `${dir}/manifest.json`, data);
    commitJson(staged);
  } catch {
    failEdit(400, "Failed to update unit manifest.");
  }
}

function validateSliceSpec(header, rawParams, maxSlices) {
  if (!rawParams || typeof rawParams !== "object") {
    failEdit(400, "Slice parameters are required.");
  }
  const hasCellSize = rawParams.cellWidth !== undefined || rawParams.cellHeight !== undefined;
  const hasGrid = rawParams.cols !== undefined || rawParams.rows !== undefined;
  if (hasCellSize === hasGrid) {
    failEdit(400, "Specify either { cellWidth, cellHeight } or { cols, rows }.");
  }
  const skipEmpty = rawParams.skipEmpty === undefined ? false : rawParams.skipEmpty;
  if (typeof skipEmpty !== "boolean") {
    failEdit(400, "skipEmpty must be a boolean.");
  }

  let cols;
  let rows;
  let cellWidth;
  let cellHeight;

  if (hasCellSize) {
    cellWidth = rawParams.cellWidth;
    cellHeight = rawParams.cellHeight;
    if (!Number.isInteger(cellWidth) || cellWidth < 1 || cellWidth > MAX_DIMENSION
      || !Number.isInteger(cellHeight) || cellHeight < 1 || cellHeight > MAX_DIMENSION) {
      failEdit(400, `cellWidth and cellHeight must be integers between 1 and ${MAX_DIMENSION}.`);
    }
    if (header.width % cellWidth !== 0 || header.height % cellHeight !== 0) {
      failEdit(400, `Cell size ${cellWidth}x${cellHeight} does not evenly divide ${header.width}x${header.height} image.`);
    }
    cols = header.width / cellWidth;
    rows = header.height / cellHeight;
  } else {
    cols = rawParams.cols;
    rows = rawParams.rows;
    if (!Number.isInteger(cols) || cols < 1 || cols > MAX_DIMENSION
      || !Number.isInteger(rows) || rows < 1 || rows > MAX_DIMENSION) {
      failEdit(400, `cols and rows must be integers between 1 and ${MAX_DIMENSION}.`);
    }
    if (header.width % cols !== 0 || header.height % rows !== 0) {
      failEdit(400, `Grid ${cols}x${rows} does not evenly divide ${header.width}x${header.height} image.`);
    }
    cellWidth = header.width / cols;
    cellHeight = header.height / rows;
  }

  const totalCells = cols * rows;
  if (totalCells > MAX_GRID_CELLS) {
    failEdit(400, `Sprite sheet grid has too many cells (${totalCells}; max ${MAX_GRID_CELLS}).`);
  }
  if (!skipEmpty && totalCells > maxSlices) {
    failEdit(400, `Sprite sheet would produce ${totalCells} slices (max ${maxSlices}).`);
  }

  return { cols, rows, cellWidth, cellHeight, skipEmpty };
}

function normalizeEditOp(op, params) {
  if (op === "crop") {
    return { op: "crop", x: params.x, y: params.y, width: params.width, height: params.height };
  }
  if (op === "resize") {
    return { op: "resize", scale: params.scale };
  }
  return {
    op: "cutout",
    color: params?.color ?? "#ff00ff",
    tolerance: params?.tolerance ?? 0,
    edgeFlood: params?.edgeFlood ?? true,
  };
}

function runWorkerProcess(payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: payload });
    let settled = false;
    let settling = false;
    const finish = (fn, value) => {
      if (settled || settling) return;
      settling = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {}).finally(() => {
        settled = true;
        fn(value);
      });
    };
    const timer = setTimeout(() => {
      finish(reject, new DarkroomEditError(504, "Image processing timed out."));
    }, timeoutMs);

    worker.once("message", (msg) => {
      if (msg?.ok) {
        finish(resolve, msg);
      } else {
        finish(reject, new DarkroomEditError(msg?.status || 400, msg?.error || "Image processing failed."));
      }
    });
    worker.once("error", (error) => {
      finish(reject, new DarkroomEditError(400, error?.message || "Image processing failed."));
    });
    worker.once("exit", (code) => {
      if (!settled && !settling) {
        settled = true;
        clearTimeout(timer);
        reject(new DarkroomEditError(500, `Image worker exited unexpectedly (code ${code}).`));
      }
    });
  });
}

async function runInWorker(payload, timeoutMs, opts = {}) {
  const limit = opts.maxConcurrentWorkers ?? MAX_CONCURRENT_WORKERS;
  await acquireWorkerSlot(limit);
  opts.onWorkerState?.({ phase: "start", activeWorkers });
  try {
    return await runWorkerProcess(payload, timeoutMs);
  } finally {
    releaseWorkerSlot();
    opts.onWorkerState?.({ phase: "end", activeWorkers });
  }
}

function executeWorkerTask(data) {
  const { kind, op, params, buffer, limits } = data;
  const input = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);

  if (kind === "edit") {
    let out;
    if (op === "crop") out = cropPng(input, params);
    else if (op === "resize") out = resizePng(input, params);
    else if (op === "cutout") out = cutoutBackgroundPng(input, params ?? {});
    else throw new DarkroomEditError(400, `Unsupported edit operation "${op}".`);

    if (out.length > limits.maxTotalOutputBytes) {
      throw new DarkroomEditError(
        413,
        `Edited image exceeds maximum output size (${formatByteCap(limits.maxTotalOutputBytes)}).`,
      );
    }
    const header = inspectPngHeader(out);
    return { ok: true, data: out, width: header.width, height: header.height };
  }

  if (kind === "slice") {
    const slices = sliceSpriteSheetPng(input, { ...params, maxSlices: limits.maxSlices });
    if (slices.length === 0) {
      throw new DarkroomEditError(400, "Sprite sheet has no non-empty slices.");
    }
    if (slices.length > limits.maxSlices) {
      throw new DarkroomEditError(400, `Sprite sheet produced ${slices.length} slices (max ${limits.maxSlices}).`);
    }
    let totalBytes = 0;
    for (const slice of slices) {
      totalBytes += slice.data.length;
      if (totalBytes > limits.maxTotalOutputBytes) {
        throw new DarkroomEditError(
          413,
          `Total slice output exceeds maximum size (${formatByteCap(limits.maxTotalOutputBytes)}).`,
        );
      }
    }
    return { ok: true, slices, totalBytes };
  }

  throw new DarkroomEditError(400, "Unknown worker task.");
}

if (!isMainThread && parentPort) {
  try {
    parentPort.postMessage(executeWorkerTask(workerData));
  } catch (error) {
    const status = error instanceof DarkroomEditError ? error.status : 400;
    const message = error instanceof Error ? error.message : "Image processing failed.";
    parentPort.postMessage({ ok: false, status, error: message });
  }
}

export async function handleDarkroomEdit(req, res, roots, sendJson, readBody, owner, options = {}) {
  const fail = (status, error) => sendJson(res, status, { ok: false, error });
  if (req.method !== "POST") return fail(405, "method not allowed");
  if (!owner) return fail(403, "owner-only");

  const home = options.vibesquadHome ?? darkroomHome();
  const maxInputBytes = options.maxInputBytes ?? MAX_INPUT_BYTES;
  const maxSlices = options.maxSlices ?? MAX_SLICES;
  const maxTotalOutputBytes = options.maxTotalOutputBytes ?? MAX_TOTAL_OUTPUT_BYTES;
  const workerTimeoutMs = options.workerTimeoutMs ?? WORKER_TIMEOUT_MS;
  const maxProjectQueueDepth = options.maxProjectQueueDepth ?? MAX_PROJECT_QUEUE_DEPTH;
  const maxConcurrentWorkers = options.maxConcurrentWorkers ?? MAX_CONCURRENT_WORKERS;
  const workerOpts = { maxConcurrentWorkers, onWorkerState: options._onWorkerState };
  const action = new URL(req.url, "http://x").pathname.split("/").at(-1);
  if (action !== "edit" && action !== "slice") return fail(404, "unknown darkroom edit route");

  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return fail(error?.status === 413 ? 413 : 400, error?.status === 413 ? "Request body too large." : "Invalid JSON body.");
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail(400, "Request body must be a JSON object.");
  }
  if (!safeProject(body.project)) return fail(400, "Invalid project.");
  if (!ALLOWED_SOURCES.has(body.source)) return fail(400, "Invalid source.");
  if (!safeMedia(body.path)) return fail(403, "Invalid media path.");

  const c = await confineReq(body.cwd, roots);
  if (c.error) return fail(c.status ?? 400, c.error);

  const project = body.project;
  const source = body.source;
  const relPath = body.path;
  const queueKey = `${home}:${project}`;

  try {
    const result = await runPerProject(queueKey, async () => {
      let root;
      try {
        root = resolveSourceRoot(home, c.cwd, project, source);
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") {
          failEdit(404, "Source asset not found.");
        }
        failEdit(403, "Source root is not accessible.");
      }
      if (!root) failEdit(403, "Source root is not accessible.");

      const inputBuf = readConfinedSource(root, relPath, maxInputBytes);

      let header;
      try {
        header = inspectPngHeader(inputBuf);
      } catch (error) {
        failEdit(400, error?.message || "Invalid PNG image.");
      }

      const target = resolveOutputTarget(source, relPath, body);
      const parentTake = `${source}:${relPath}`;
      const ts = new Date().toISOString();

      if (action === "edit") {
        const op = body.op;
        if (!EDIT_OPS.has(op)) {
          failEdit(400, 'Edit op must be one of "crop", "resize", or "cutout".');
        }
        const params = body.params ?? {};
        if (!params || typeof params !== "object" || Array.isArray(params)) {
          failEdit(400, "Edit params must be an object.");
        }

        const workerResult = await runInWorker(
          {
            kind: "edit",
            op,
            params,
            buffer: inputBuf,
            limits: { maxTotalOutputBytes },
          },
          workerTimeoutMs,
          workerOpts,
        );
        const outBuf = Buffer.from(
          workerResult.data.buffer,
          workerResult.data.byteOffset,
          workerResult.data.byteLength,
        );

        const { generatedRoot, targetDir } = ensureOutputDir(home, project, target.lane, target.unit, target.subdir);
        const written = writeVersionedPng(targetDir, target.fileName, outBuf);
        const unitFile = target.subdir ? `${target.subdir}/${written.fileName}` : written.fileName;
        const generatedPath = `${target.lane}/${target.unit}/${unitFile}`;
        const editOp = normalizeEditOp(op, params);

        try {
          appendManifestEntries(generatedRoot, target.lane, target.unit, target.sourceUnitFile, [{
            file: unitFile,
            parentTake,
            editOp,
            ts,
            verdict: "NEEDS_REVIEW",
          }]);
        } catch (error) {
          discardFiles([written.fullPath]);
          throw error;
        }

        return {
          ok: true,
          take: {
            source: "generated",
            path: generatedPath,
            lane: target.lane,
            unit: target.unit,
            file: unitFile,
            name: written.fileName,
            size: outBuf.length,
            width: workerResult.width,
            height: workerResult.height,
            parentTake,
            editOp,
            ts,
            verdict: "NEEDS_REVIEW",
          },
        };
      }

      // action === "slice"
      const rawSliceParams = body.params && typeof body.params === "object" && !Array.isArray(body.params)
        ? body.params
        : body;
      const spec = validateSliceSpec(header, rawSliceParams, maxSlices);

      const workerResult = await runInWorker(
        {
          kind: "slice",
          params: { cols: spec.cols, rows: spec.rows, skipEmpty: spec.skipEmpty },
          buffer: inputBuf,
          limits: { maxSlices, maxTotalOutputBytes },
        },
        workerTimeoutMs,
        workerOpts,
      );

      const slices = workerResult.slices.map((s) => ({
        ...s,
        data: Buffer.from(s.data.buffer, s.data.byteOffset, s.data.byteLength),
      }));

      const { generatedRoot, targetDir } = ensureOutputDir(home, project, target.lane, target.unit, target.subdir);
      const baseName = stripExt(target.fileName);
      const written = writeSliceBatch(targetDir, baseName, slices, options._onBeforeSliceWrite);

      const manifestEntries = [];
      const takes = [];
      for (const item of written) {
        const unitFile = target.subdir ? `${target.subdir}/${item.fileName}` : item.fileName;
        const generatedPath = `${target.lane}/${target.unit}/${unitFile}`;
        const editOp = {
          op: "slice",
          cols: spec.cols,
          rows: spec.rows,
          cellWidth: spec.cellWidth,
          cellHeight: spec.cellHeight,
          skipEmpty: spec.skipEmpty,
          index: item.slice.index,
          row: item.slice.row,
          col: item.slice.col,
        };
        manifestEntries.push({
          file: unitFile,
          parentTake,
          editOp,
          ts,
          verdict: "NEEDS_REVIEW",
        });
        takes.push({
          source: "generated",
          path: generatedPath,
          lane: target.lane,
          unit: target.unit,
          file: unitFile,
          name: item.fileName,
          size: item.slice.data.length,
          width: item.slice.width,
          height: item.slice.height,
          index: item.slice.index,
          row: item.slice.row,
          col: item.slice.col,
          parentTake,
          editOp,
          ts,
          verdict: "NEEDS_REVIEW",
        });
      }

      try {
        appendManifestEntries(generatedRoot, target.lane, target.unit, target.sourceUnitFile, manifestEntries);
      } catch (error) {
        discardFiles(written.map((item) => item.fullPath));
        throw error;
      }

      return {
        ok: true,
        count: takes.length,
        totalBytes: workerResult.totalBytes,
        takes,
      };
    }, maxProjectQueueDepth);

    return sendJson(res, 200, result);
  } catch (error) {
    if (error instanceof DarkroomEditError) {
      return fail(error.status, error.message);
    }
    return fail(400, error?.message || "Invalid Darkroom edit request.");
  } finally {
    resetDarkroomCache();
  }
}
