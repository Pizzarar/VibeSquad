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
const CACHE_MAX = 24;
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
  if (!normalized || normalized === ".") return "";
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

function listSubfolders(root, rootStat, scopeDir, max = 1000) {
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

function runAdapters(files, truncated) {
  const results = [];
  const react = new Map([...files].filter(([file]) => reactSource.test(file)));
  const godot = new Map([...files].filter(([file]) => godotSource.test(file)));
  if ([...react].some(([file, source]) => /\.[jt]sx$/.test(file) ||
      /(?:from\s*|require\(\s*)["'](?:react|react-router(?:-dom)?)["']/.test(source))) {
    results.push(scanReact(react, truncated));
  }
  if (godot.size) results.push(scanGodot(godot, truncated));
  return results;
}

function nodeInScope(file, scopeDir) {
  const clean = file.replaceAll("\\", "/").replace(/^(\.\/)+/, "");
  return clean === scopeDir || clean.startsWith(`${scopeDir}/`);
}

function scopeGraphToFolder(wholeGraph, scopeDir, folders, now) {
  const inScopeIds = new Set(wholeGraph.nodes.filter((node) => nodeInScope(node.file, scopeDir)).map((node) => node.id));
  const nodeById = new Map(wholeGraph.nodes.map((node) => [node.id, node]));
  const externalFrom = new Map();
  for (const edge of wholeGraph.edges) {
    if (!inScopeIds.has(edge.from) && inScopeIds.has(edge.to)) {
      const fromNode = nodeById.get(edge.from);
      if (!fromNode) continue;
      const set = externalFrom.get(edge.to) ?? new Set();
      set.add(fromNode.label);
      externalFrom.set(edge.to, set);
    }
  }
  const nodes = wholeGraph.nodes
    .filter((node) => inScopeIds.has(node.id))
    .map((node) => {
      const ext = externalFrom.get(node.id);
      if (!ext?.size) return node;
      return {
        ...node,
        meta: {
          ...node.meta,
          externalIncoming: true,
          externalFrom: [...ext].sort().slice(0, 5),
        },
      };
    });
  const edges = wholeGraph.edges.filter((edge) => inScopeIds.has(edge.from) && inScopeIds.has(edge.to));
  const issues = wholeGraph.issues
    .filter((issue) => inScopeIds.has(issue.nodeId))
    .map((issue) => {
      if (!issue.relatedNodeIds) return issue;
      const relatedNodeIds = issue.relatedNodeIds.filter((id) => inScopeIds.has(id));
      const { relatedNodeIds: _drop, ...rest } = issue;
      return relatedNodeIds.length ? { ...rest, relatedNodeIds } : rest;
    });
  const adapters = [...new Set(nodes.map((node) => node.adapter))].sort();
  const results = adapters.map((adapter) => {
    const adapterNodes = nodes.filter((node) => node.adapter === adapter);
    const adapterIds = new Set(adapterNodes.map((node) => node.id));
    return {
      adapter,
      nodes: adapterNodes,
      edges: edges.filter((edge) => adapterIds.has(edge.from) && adapterIds.has(edge.to)),
      issues: issues.filter((issue) => adapterIds.has(issue.nodeId)),
    };
  });
  return buildGraph({
    root: wholeGraph.root,
    scannedAt: new Date(now).toISOString(),
    limits: wholeGraph.limits,
    truncated: false,
    scopedFolder: scopeDir,
    scopedLinks: "project",
    folders: folders?.length ? folders : undefined,
    results,
  });
}

function storeCache(key, now, graph) {
  cache.delete(key);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { at: now, graph });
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
  if (scopeDir) {
    const wholeKey = JSON.stringify([root, stat.dev, stat.ino, "", limits]);
    const wholeHit = cache.get(wholeKey);
    const wholeFresh = wholeHit && now >= wholeHit.at && now - wholeHit.at < TTL;
    let wholeGraph = !refresh && wholeFresh ? wholeHit.graph : undefined;
    if (!wholeGraph) {
      const wholeScan = collect(root, stat, limits, "");
      const wholeFolders = wholeScan.truncated ? listSubfolders(root, stat, "") : undefined;
      wholeGraph = buildGraph({
        root,
        scannedAt: new Date(now).toISOString(),
        limits,
        truncated: wholeScan.truncated,
        truncationReasons: wholeScan.truncationReasons,
        folders: wholeFolders?.length ? wholeFolders : undefined,
        results: runAdapters(wholeScan.files, wholeScan.truncated),
      });
      // Populate whole-project cache only on a miss so refreshing a folder never mutates whole-project cache state.
      if (!wholeFresh) storeCache(wholeKey, now, wholeGraph);
    }
    if (!wholeGraph.truncated) {
      const folders = listSubfolders(root, stat, scopeDir);
      const graph = scopeGraphToFolder(wholeGraph, scopeDir, folders, now);
      storeCache(key, now, graph);
      return structuredClone(graph);
    }
  }
  const { files, truncated, truncationReasons } = collect(root, stat, limits, scopeDir);
  const folders = truncated || scopeDir ? listSubfolders(root, stat, scopeDir) : undefined;
  const scopedLinks = scopeDir ? "folder" : undefined;
  const results = runAdapters(files, truncated).map((result) => scopedLinks === "folder"
    ? {
        ...result,
        issues: result.issues.map((issue) => issue.kind === "dead-screen"
          ? { ...issue, message: "No link from inside this folder" }
          : issue),
      }
    : result);
  const graph = buildGraph({
    root,
    scannedAt: new Date(now).toISOString(),
    limits,
    truncated,
    truncationReasons,
    scopedFolder: scopeDir || undefined,
    scopedLinks,
    folders: folders?.length ? folders : undefined,
    results,
  });
  storeCache(key, now, graph);
  return structuredClone(graph);
}
