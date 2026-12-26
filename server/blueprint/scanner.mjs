import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildGraph } from "./schema.mjs";
import { scanGodot } from "./adapters/godot.mjs";
import { scanReact } from "./adapters/react.mjs";

export const MAX_FILES = 2000;
export const MAX_VISITS = 20_000;
export const MAX_DEPTH = 24;
export const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const defaults = { maxFiles: MAX_FILES, maxVisits: MAX_VISITS, maxDepth: MAX_DEPTH,
  maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_TOTAL_BYTES };
const TTL = 30_000;
const cache = new Map();
const skip = new Set(["node_modules", "dist", "build", "target", "coverage", "vendor", "test", "tests", "__tests__",
  "sample", "samples", "example", "examples", "fixtures"]);
// Tests, demos and tooling mount pretend screens; they are not part of the app.
const testFile = /(?:\.(?:test|spec|stories)\.[cm]?[jt]sx?|^demo\.[jt]sx)$/;
const godotSkip = new Set(["tools", "addons", "playtest"]);
const godotTestFile = /(?:^|_)(?:tests?|smoke|playthrough|playtest)(?:_|\.)/i;
const godotFile = /\.(?:tscn|gd)$/;
const isTestFile = (file) => {
  const name = file.slice(file.lastIndexOf("/") + 1);
  return testFile.test(name) ||
    godotFile.test(name) && (godotTestFile.test(name) || file.split("/").slice(0, -1).some((dir) => godotSkip.has(dir)));
};
const sources = /(?:\.[cm]?[jt]sx?$|\.(?:tscn|gd)$|^project\.godot$)/;
const reactSource = /\.[cm]?[jt]sx?$/;
const godotSource = /(?:\.(?:tscn|gd)$|(?:^|\/)project\.godot$)/;
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

function readSource(target, expected, limit) {
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !sameFile(stat, expected) || realpathSync(target) !== target ||
        !sameFile(stat, lstatSync(target))) return;
    if (stat.size > limit) return null;
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!read) break;
      offset += read;
    }
    return offset > stat.size ? null : { text: bytes.toString("utf8", 0, offset), bytes: offset };
  } finally {
    closeSync(fd);
  }
}

function normalizeScopeFolder(root, rawFolder) {
  if (typeof rawFolder !== "string" || rawFolder.includes("\0")) {
    const error = new Error("Invalid Blueprint folder");
    error.code = "EINVAL";
    throw error;
  }
  const normalized = rawFolder.replaceAll("\\", "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (!normalized) return "";
  if (normalized.startsWith("/") || normalized.startsWith("~") || /^[A-Za-z]:/.test(normalized) ||
      normalized.split("/").some((seg) => seg === ".." || seg === "" || seg.toLowerCase() === ".git")) {
    const error = new Error("Invalid Blueprint folder");
    error.code = "EINVAL";
    throw error;
  }
  const target = join(root, normalized);
  if (realpathSync(target) !== target) {
    const error = new Error("Blueprint folder escapes project root");
    error.code = "EPERM";
    throw error;
  }
  if (!lstatSync(target).isDirectory()) {
    const error = new Error("Blueprint folder is not a directory");
    error.code = "ENOTDIR";
    throw error;
  }
  return normalized;
}

function listSubfolders(root, rootStat, scopeDir, max = 200) {
  const target = join(root, scopeDir);
  if (realpathSync(target) !== target || !sameFile(rootStat, lstatSync(root))) return [];
  const names = [];
  const handle = opendirSync(target);
  try {
    for (let entry; (entry = handle.readSync());) {
      if (entry.name.startsWith(".") || skip.has(entry.name) || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) names.push(entry.name);
      if (names.length >= max) break;
    }
  } finally {
    handle.closeSync();
  }
  return names.sort().map((name) => (scopeDir ? `${scopeDir}/${name}` : name));
}

function collect(root, rootStat, limits, scopeDir = "") {
  const files = new Map();
  let visits = 0;
  let bytes = 0;
  const truncationReasons = new Set();
  let stopped = false;
  function walk(dir, depth) {
    const target = join(root, dir);
    if (realpathSync(target) !== target || !sameFile(rootStat, lstatSync(root))) {
      truncationReasons.add("Project files changed or became unavailable.");
      return;
    }
    const entries = [];
    const handle = opendirSync(target);
    try {
      for (let entry; (entry = handle.readSync());) {
        if (++visits > limits.maxVisits) {
          truncationReasons.add(`Visit cap hit (limit: ${limits.maxVisits}).`);
          stopped = true;
          break;
        }
        if (!entry.name.startsWith(".") && !skip.has(entry.name) && !entry.isSymbolicLink()) entries.push(entry.name);
      }
    } finally {
      handle.closeSync();
    }
    if (realpathSync(target) !== target || !sameFile(rootStat, lstatSync(root))) {
      truncationReasons.add("Project files changed or became unavailable.");
      return;
    }
    for (const name of entries.sort()) {
      const file = dir ? dir + "/" + name : name;
      const path = join(root, file);
      try {
        const stat = lstatSync(path);
        if (stat.isSymbolicLink() || realpathSync(path) !== path) continue;
        if (stat.isDirectory()) {
          if (depth >= limits.maxDepth) truncationReasons.add(`Depth cap hit (limit: ${limits.maxDepth}).`);
          else if (!stopped) walk(file, depth + 1);
        } else if (stat.isFile() && sources.test(name) && !isTestFile(file)) {
          if (files.size >= limits.maxFiles) {
            truncationReasons.add(`File cap hit (limit: ${limits.maxFiles}).`);
            stopped = true;
            return;
          }
          if (!sameFile(rootStat, lstatSync(root))) {
            truncationReasons.add("Project files changed or became unavailable.");
            return;
          }
          const source = readSource(path, stat, Math.min(limits.maxFileBytes, limits.maxTotalBytes - bytes));
          if (source === null) {
            if (stat.size > limits.maxFileBytes) truncationReasons.add(`Per-file size cap hit (${limits.maxFileBytes} bytes).`);
            if (stat.size > limits.maxTotalBytes - bytes) truncationReasons.add(`Total size cap hit (${limits.maxTotalBytes} bytes).`);
            if (stat.size <= Math.min(limits.maxFileBytes, limits.maxTotalBytes - bytes)) {
              truncationReasons.add("Project files changed or became unavailable.");
            }
          }
          if (source) {
            bytes += source.bytes;
            files.set(file, source.text);
          }
        }
      } catch (error) {
        if (!["ENOENT", "ENOTDIR", "ELOOP", "EISDIR", "EACCES", "EPERM"].includes(error.code)) throw error;
        truncationReasons.add("Project files changed or became unavailable.");
      }
    }
  }
  walk(scopeDir, 0);
  return { files, truncated: truncationReasons.size > 0, truncationReasons: [...truncationReasons].sort() };
}

export function scanBlueprint(rawRoot, { refresh = false, now = Date.now(), folder, ...options } = {}) {
  const root = realpathSync(rawRoot);
  if (root !== resolve(rawRoot) || !lstatSync(root).isDirectory()) throw new Error("Invalid Blueprint root");
  const scopeDir = folder ? normalizeScopeFolder(root, folder) : "";
  const limits = Object.fromEntries(Object.entries(defaults).map(([key, max]) => {
    const value = options[key] ?? max;
    if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new RangeError("Invalid Blueprint limit: " + key);
    return [key, value];
  }));
  const stat = lstatSync(root);
  const key = JSON.stringify([root, stat.dev, stat.ino, scopeDir, limits]);
  const hit = cache.get(key);
  if (!refresh && hit && now >= hit.at && now - hit.at < TTL) {
    return structuredClone({ ...hit.graph, cached: true });
  }
  const { files, truncated, truncationReasons } = collect(root, stat, limits, scopeDir);
  const folders = truncated || scopeDir ? listSubfolders(root, stat, scopeDir) : undefined;
  const results = [];
  const react = new Map([...files].filter(([file]) => reactSource.test(file)));
  const godot = new Map([...files].filter(([file]) => godotSource.test(file)));
  if ([...react].some(([file, source]) => /\.[jt]sx$/.test(file) ||
      /(?:from\s*|require\(\s*)["'](?:react|react-router(?:-dom)?)["']/.test(source))) {
    results.push(scanReact(react, truncated));
  }
  if (godot.size) results.push(scanGodot(godot, truncated));
  const graph = buildGraph({
    root,
    scannedAt: new Date(now).toISOString(),
    limits,
    truncated,
    truncationReasons,
    scopedFolder: scopeDir || undefined,
    folders: folders?.length ? folders : undefined,
    results,
  });
  cache.delete(key);
  if (cache.size >= 8) cache.delete(cache.keys().next().value);
  cache.set(key, { at: now, graph });
  return structuredClone(graph);
}
