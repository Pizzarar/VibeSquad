import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, createReadStream, fstatSync, lstatSync, mkdirSync, openSync, read as fsRead, readFileSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { opendir } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, posix, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { isFileLockError, withFileLock } from "./file-lock.mjs";
import { promisify } from "node:util";
import { DarkroomTrashError, moveToTrashEntry, restoreFromTrashEntry } from "./darkroom-trash.mjs";
import { confineReq, fsMime, isMediaNoise, isMediaPath, setFileReadHeaders } from "./file-search.mjs";

const readAsync = promisify(fsRead);

const DEFAULT_PAGE_SIZE = 2000;
const MAX_PAGE_SIZE = 2000;
const MAX_MUTATION_ITEMS = 2000;
const MAX_VISITS = 250_000;
const MAX_DEPTH = 32;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MANIFEST_BUDGET = 16 * 1024 * 1024;
const MAX_HASH_BYTES = 32 * 1024 * 1024;
const MAX_HASH_BUDGET = 256 * 1024 * 1024;
const MAX_SKIPPED_FOLDERS = 50;
const TTL = 30_000;
const cache = new Map();
export const resetDarkroomCache = () => cache.clear();

const STATE = ".darkroom-state.json";
const blocked = new Set([STATE, "manifest.json", ".registry", ".trash", ".git", "node_modules"]);
export const safeSegment = (s) => typeof s === "string" && !!s && !/[/\\:\p{Cc}]/u.test(s) && !/[. ]$/.test(s) && !blocked.has(s.toLowerCase());
export const safeProject = (s) => safeSegment(s) && !s.startsWith(".") && !s.includes("..") && s === s.trim();

export const safeMedia = (path) => typeof path === "string" && path.split("/").every(safeSegment) && isMediaPath(path);
export const darkroomHome = () => process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");

// Each anchor is trusted (configured home or confined cwd). Disallow redirected
// source roots as well as links within them, including links to sibling projects.
export function sourceRoot([anchor, ...parts]) {
  const expected = join(realpathSync(anchor), ...parts);
  if (realpathSync(expected) !== expected) return null;
  return expected;
}

export function confinedStat(root, path, optional = false) {
  const target = join(root, path);
  const stat = lstatSync(target, { throwIfNoEntry: !optional });
  if (!stat) return;
  if (stat.isSymbolicLink()) return null;
  const real = realpathSync(target);
  if (!real.startsWith(root + sep) || real !== target) return null;
  return stat;
}

// Open only regular files, then verify the descriptor before reading any bytes.
export function openFile(root, path) {
  const st = confinedStat(root, path);
  if (!st?.isFile()) return null;
  const fd = openSync(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (opened.isFile() && st.dev === opened.dev && st.ino === opened.ino) return { fd, stat: opened };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  closeSync(fd);
  return null;
}

const string = (value) => typeof value === "string" ? value : undefined;

// Reads tolerate missing files. Mutations fail closed on malformed or redirected JSON.
function readJson(root, path, budget) {
  let opened;
  try {
    opened = openFile(root, path);
    if (!opened) throw new Error("Invalid metadata path");
    if (opened.stat.size > Math.min(MAX_MANIFEST_BYTES, budget?.remaining ?? Infinity)) {
      if (budget) budget.truncated = true;
      throw new Error("Metadata too large");
    }
    if (budget) budget.remaining -= opened.stat.size;
    return JSON.parse(readFileSync(opened.fd, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  } finally {
    if (opened) closeSync(opened.fd);
  }
}

export function manifestFor(root, dir, budget) {
  const data = readJson(root, dir + "/manifest.json", budget);
  if (data === undefined) return;
  if (!Array.isArray(data?.entries)) throw new Error("Invalid manifest");
  const entries = new Map();
  for (const entry of data.entries) {
    if (typeof entry?.file !== "string") continue;
    const file = posix.normalize(entry.file.replaceAll("\\", "/"));
    if (file !== "gallery.png" && safeMedia(file)) entries.set(file, entry);
  }
  return { data, entries, unit: string(data.unit), lane: string(data.lane), kind: string(data.kind) };
}

function readVerdicts(root) {
  const state = readJson(root, STATE);
  if (state === undefined) return {};
  if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("Invalid verdicts");
  return state;
}

function metadata(path, manifest, verdicts) {
  const [lane, unit, ...rest] = path.split("/");
  const fallbackVerdict = string(verdicts?.["generated:" + path]);
  if (!rest.length) return { lane: unit ? lane : undefined, ...(fallbackVerdict ? { verdict: fallbackVerdict } : {}) };
  const file = rest.join("/");
  const entry = manifest?.entries.get(file);
  const base = { lane: manifest?.lane ?? lane, unit: manifest?.unit ?? unit, file };
  if (!entry) return fallbackVerdict ? { ...base, verdict: fallbackVerdict } : base;
  return {
    ...base,
    pinned: typeof entry.pinned === "boolean" ? entry.pinned : undefined,
    pruned: typeof entry.pruned === "boolean" ? entry.pruned : undefined,
    takeLabel: string(entry.takeLabel), layer: string(entry.layer), anchorRef: string(entry.anchorRef),
    parentTake: entry.parentTake ? string(entry.parentTake) : undefined,
    round: Number.isInteger(entry.round) ? entry.round : undefined,
    kind: string(entry.kind) ?? manifest.kind, mediaKind: string(entry.mediaKind),
    tags: Array.isArray(entry.tags) ? entry.tags.filter((tag) => typeof tag === "string") : undefined,
    prompt: string(entry.prompt), agent: string(entry.agent), provider: string(entry.provider),
    model: string(entry.model), verdict: string(entry.verdict) ?? fallbackVerdict, palette: string(entry.palette),
    promotedTo: string(entry.promotedTo) ?? string(entry.canonPath), ts: string(entry.ts),
  };
}

async function hashOpenedFileAsync(fd, maxBytes) {
  if (maxBytes <= 0) return;
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, maxBytes)));
  let pos = 0;
  while (pos < maxBytes) {
    const { bytesRead } = await readAsync(fd, buf, 0, Math.min(buf.length, maxBytes - pos), pos);
    if (!bytesRead) break;
    hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    pos += bytesRead;
  }
  return hash.digest("hex");
}

async function attachContentHashes(items, rootBySource) {
  const bySize = new Map();
  for (const item of items) {
    if (item.pruned || item.size <= 0 || item.size > MAX_HASH_BYTES) continue;
    const list = bySize.get(item.size);
    if (list) list.push(item);
    else bySize.set(item.size, [item]);
  }
  let remaining = MAX_HASH_BUDGET;
  for (const group of bySize.values()) {
    if (group.length < 2) continue;
    for (const item of group) {
      if (remaining < item.size) return;
      const root = rootBySource.get(item.source);
      if (!root) continue;
      let opened;
      try {
        opened = openFile(root, item.path);
        if (!opened || opened.stat.size !== item.size) continue;
        const limit = Math.min(opened.stat.size, MAX_HASH_BYTES, remaining);
        const digest = await hashOpenedFileAsync(opened.fd, limit);
        if (digest) {
          item.contentHash = digest;
          remaining -= limit;
        }
      } catch {
        // Ignore transient reads during hashing.
      } finally {
        if (opened) closeSync(opened.fd);
      }
    }
  }
}

async function buildIndex(sources, includeNoise) {
  let verdicts = {};
  const pruned = [];
  const items = [];
  const counts = { generated: 0, scratch: 0, repoScratch: 0 };
  const budget = { remaining: MANIFEST_BUDGET, truncated: false };
  const rootBySource = new Map();
  const skippedSeen = new Set();
  const skippedFolders = [];
  let visits = 0;
  let visitLimitHit = false;
  const full = () => visits > MAX_VISITS;

  const noteSkipped = (source, dir, reason) => {
    const folder = dir || "/";
    const key = `${source}\0${folder}\0${reason}`;
    if (skippedSeen.has(key) || skippedFolders.length >= MAX_SKIPPED_FOLDERS) return;
    skippedSeen.add(key);
    skippedFolders.push({ source, folder, reason });
  };

  async function walk(source, root, dir = "", depth = 0, manifest, livePruned) {
    if (depth > MAX_DEPTH) {
      budget.truncated = true;
      noteSkipped(source, dir, "too deep");
      return;
    }
    if (source === "generated" && depth === 2) {
      livePruned = new Set();
      const beforeTruncated = budget.truncated;
      try {
        manifest = manifestFor(root, dir, budget);
      } catch (error) {
        if (budget.truncated && !beforeTruncated) noteSkipped(source, dir, "manifest too large");
        else if (error?.message === "Metadata too large") {
          budget.truncated = true;
          noteSkipped(source, dir, "manifest too large");
        }
        // A malformed or partially written manifest never hides live media.
      }
      for (const [file, entry] of manifest?.entries ?? []) {
        if (entry.pruned !== true) continue;
        const path = dir + "/" + file;
        let liveStat;
        try { liveStat = confinedStat(root, path, true); } catch { /* treat as not live */ }
        if (liveStat?.isFile()) {
          // A file physically present on disk must not be hidden as a pruned ghost.
          livePruned.add(file);
          continue;
        }
        const fields = metadata(path, manifest);
        pruned.push({
          source, path, name: posix.basename(path), ext: extname(path).slice(1).toLowerCase(),
          size: 0, modifiedAt: fields.ts ?? "", ...fields,
        });
      }
    }
    let entries;
    try {
      entries = await opendir(join(root, dir));
    } catch (error) {
      if (error?.code !== "ENOENT") noteSkipped(source, dir, "unreadable");
      return;
    }
    for await (const entry of entries) {
      if (++visits > MAX_VISITS) {
        visitLimitHit = true;
        noteSkipped(source, dir, "too many files to scan at once");
        return;
      }
      const name = entry.name;
      if (!safeSegment(name)) continue;
      if (entry.isSymbolicLink()) {
        if (name && !name.startsWith(".")) {
          // Record symlinked directories so owners know a link was not followed.
          const path = dir ? dir + "/" + name : name;
          noteSkipped(source, path, "symlink skipped");
        }
        continue;
      }
      const path = dir ? dir + "/" + name : name;
      try {
        if (entry.isDirectory()) {
          if (!includeNoise && (isMediaNoise(path + "/") || (source !== "generated" && isMediaNoise("scratch/" + path + "/")))) continue;
          if (confinedStat(root, path)?.isDirectory()) await walk(source, root, path, depth + 1, manifest, livePruned);
        } else if (entry.isFile() && isMediaPath(name)) {
          const stat = confinedStat(root, path);
          if (!stat?.isFile()) continue;
          const fields = source === "generated" ? metadata(path, manifest, verdicts) : { unit: dir.split("/")[0] || undefined };
          if (fields.pruned) {
            if (!fields.file || !livePruned?.has(fields.file)) continue; // already indexed from the manifest
            delete fields.pruned;
          }
          if (source === "scratch") fields.verdict = string(verdicts["scratch:" + path]);
          items.push({
            source, path, name, ext: extname(name).slice(1).toLowerCase(),
            size: stat.size, modifiedAt: stat.mtime.toISOString(), ...fields,
          });
          counts[source === "repo-scratch" ? "repoScratch" : source]++;
        }
        if (full()) return;
      } catch {
        // A producer can rename or remove an entry during a scan.
      }
    }
  }

  for (const [source, parts] of sources) {
    if (full()) {
      visitLimitHit = true;
      noteSkipped(source, "/", "too many files to scan at once");
      break;
    }
    try {
      const root = sourceRoot(parts);
      if (root) rootBySource.set(source, root);
      if (root && source === "generated") {
        try { verdicts = readVerdicts(root); } catch { /* optional sidecar */ }
      }
      if (root) await walk(source, root);
    } catch {
      // All three roots are optional.
    }
  }
  await attachContentHashes(items, rootBySource);
  items.push(...pruned);
  counts.generated += pruned.length;
  items.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  return { items, counts, verdicts, truncated: visitLimitHit || budget.truncated, skippedFolders, listVersion: randomUUID() };
}

function pageCountsOf(page) {
  const counts = { generated: 0, scratch: 0, repoScratch: 0 };
  for (const item of page) {
    counts[item.source === "repo-scratch" ? "repoScratch" : item.source]++;
  }
  return counts;
}

function parsePageParam(raw, fallback, min, max) {
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

function indexFor(sources, includeNoise) {
  const key = JSON.stringify([includeNoise, ...sources]);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.index;
  cache.delete(key);
  if (cache.size >= 8) cache.delete(cache.keys().next().value);
  const index = buildIndex(sources, includeNoise);
  cache.set(key, { at: Date.now(), index });
  return index;
}

export async function handleDarkroomAssets(req, res, roots, sendJson, {
  vibesquadHome = darkroomHome(),
} = {}) {
  const fail = (status, error) => sendJson(res, status, { ok: false, error });
  if (req.method !== "GET") return fail(405, "method not allowed");
  const url = new URL(req.url, "http://x");
  const params = url.searchParams;
  const project = params.get("project");
  if (!safeProject(project)) return fail(400, "invalid project");
  const c = await confineReq(params.get("cwd"), roots);
  if (c.error) return fail(c.status ?? 400, c.error);

  const sources = new Map([
    ["generated", [vibesquadHome, "generated", project]],
    ["scratch", [vibesquadHome, "scratch", project]],
    ["repo-scratch", [c.cwd, "scratch"]],
  ]);
  if (url.pathname === "/__vibesquad/darkroom/generated") {
    const explicitPaging = params.has("offset") || params.has("limit");
    const offset = parsePageParam(params.get("offset"), 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = parsePageParam(params.get("limit"), DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
    if (offset === null || limit === null) return fail(400, "invalid paging");
    const full = await indexFor(sources, params.get("includeNoise") === "1");
    const page = full.items.slice(offset, offset + limit);
    const total = full.items.length;
    const hasMore = offset + page.length < total;
    const nextOffset = hasMore ? offset + page.length : null;
    if (!explicitPaging && hasMore) {
      return sendJson(res, 200, {
        items: page,
        total,
        offset,
        limit,
        hasMore,
        nextOffset,
        counts: pageCountsOf(page),
        totalCounts: full.counts,
        verdicts: full.verdicts,
        listVersion: full.listVersion,
        truncated: true,
        skippedFolders: full.skippedFolders,
      });
    }
    return sendJson(res, 200, {
      items: page,
      total,
      offset,
      limit,
      hasMore,
      nextOffset,
      counts: full.counts,
      verdicts: full.verdicts,
      listVersion: full.listVersion,
      truncated: full.truncated,
      skippedFolders: full.skippedFolders,
    });
  }

  const parts = sources.get(params.get("source"));
  if (!parts) return fail(400, "invalid source");
  const path = params.get("path");
  if (!safeMedia(path)) return fail(403, "invalid media path");
  let opened;
  try {
    const root = sourceRoot(parts);
    opened = root && openFile(root, path);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return fail(404, "asset not found");
  }
  if (!opened) return fail(403, "asset not allowed");
  const { fd, stat } = opened;
  setFileReadHeaders(res, { mime: fsMime(path), modifiedAt: stat.mtime.toISOString(), size: stat.size });
  // pipeline closes the descriptor and destroys the response on disconnect or read failure.
  await pipeline(createReadStream(null, { fd }), res).catch(() => {});
}

function requireValid(condition) {
  if (!condition) throw new Error("Invalid Darkroom request");
}

// Create missing state directories one level at a time, never through a link.
export function mutationRoot(home, source, project, create = false) {
  let root = realpathSync(home);
  for (const segment of [source, project]) {
    const path = join(root, segment);
    if (create && !lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path);
    requireValid(confinedStat(root, segment)?.isDirectory());
    root = path;
  }
  return root;
}

// Check each parent even for missing media. A dangling link must never count
// as an absent file, and scratch can contain nested repositories.
function mediaStat(root, path, prune = false) {
  requireValid(safeMedia(path));
  let parent = root;
  const parts = path.split("/");
  for (const part of parts.slice(0, -1)) {
    const dir = join(parent, part);
    const directory = confinedStat(parent, part, true);
    if (directory === undefined) return;
    requireValid(directory?.isDirectory());
    parent = dir;
    if (prune) requireValid(!lstatSync(join(parent, ".git"), { throwIfNoEntry: false }));
  }
  const stat = confinedStat(root, path, true);
  if (stat === undefined) return;
  requireValid(stat?.isFile());
  return stat;
}

function discardTemp(tmp) {
  try { unlinkSync(tmp); } catch { /* best effort */ }
}

export function stageJson(root, path, data) {
  const dir = posix.dirname(path);
  if (dir !== ".") requireValid(confinedStat(root, dir)?.isDirectory());
  else requireValid(realpathSync(root) === root);
  const target = join(root, path);
  const tmp = target + "." + randomUUID() + ".tmp";
  const json = JSON.stringify(data) + "\n";
  requireValid(Buffer.byteLength(json) <= MAX_MANIFEST_BYTES);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try { writeFileSync(fd, json); } finally { closeSync(fd); }
    return { tmp, target };
  } catch (error) {
    discardTemp(tmp);
    throw error;
  }
}

let commitRenameImpl = renameSync;
/** Test-only seam to simulate partial manifest commit failures during prune rollback. */
export function setCommitRenameForTest(fn) {
  commitRenameImpl = fn ?? renameSync;
}

export function commitJson({ tmp, target }) {
  try {
    commitRenameImpl(tmp, target);
  } catch (error) {
    discardTemp(tmp);
    throw error;
  }
}

const MANIFEST_LOCK_STALE_MS = 30_000;
const MANIFEST_LOCK_WAIT_MS = 5_000;

export async function withUnitManifestLock(root, dir, fn, { optional = false } = {}) {
  const parts = dir.split("/");
  let parent = root;
  for (const part of parts) {
    const dirStat = confinedStat(parent, part, optional);
    if (dirStat === undefined) return fn(false);
    if (!dirStat?.isDirectory()) {
      throw new Error("Unit directory is inaccessible");
    }
    parent = join(parent, part);
  }
  const lockBase = join(root, dir, ".manifest");
  const st = lstatSync(`${lockBase}.lock`, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) {
    throw new Error("Unit manifest lock path is a symlink");
  }
  if (st && !st.isFile()) {
    throw new Error("Unit manifest lock path is invalid");
  }
  return withFileLock(lockBase, () => fn(true), {
    timeoutMs: MANIFEST_LOCK_WAIT_MS,
    staleMs: MANIFEST_LOCK_STALE_MS,
    checkProcessStart: true,
    keepProvenLive: true,
  });
}

export async function withUnitManifestLocks(unitTargets, fn, opts = {}) {
  const ordered = [...unitTargets].sort((a, b) => a.key.localeCompare(b.key));
  const unlockedKeys = new Set();
  const acquire = (idx) => idx >= ordered.length
    ? fn(unlockedKeys)
    : withUnitManifestLock(ordered[idx].root, ordered[idx].dir, (locked) => {
      if (!locked) unlockedKeys.add(ordered[idx].key);
      return acquire(idx + 1);
    }, opts);
  return acquire(0);
}

/**
 * Confined, lock-serialized write of a promotion record into a generated unit's manifest.json.
 */
export async function recordGeneratedPromotion(home, project, sourcePath, { targetPath, branch, commit }) {
  if (!safeProject(project) || !safeMedia(sourcePath)) {
    throw new Error("Invalid generated promotion path");
  }
  const root = sourceRoot([home, "generated", project]);
  if (!root) throw new Error("Generated root is inaccessible");
  const [lane, unit, ...rest] = sourcePath.split("/");
  if (!lane || !unit || !rest.length) {
    return { manifestUpdated: false };
  }
  const dir = `${lane}/${unit}`;
  const file = rest.join("/");
  return withUnitManifestLock(root, dir, () => {
    let manifest = manifestFor(root, dir);
    const nowIso = new Date().toISOString();
    if (!manifest) {
      manifest = {
        data: {
          unit,
          lane,
          entries: [{ file, promotedTo: targetPath, promotedBranch: branch, promotedCommit: commit, promotedAt: nowIso }],
        },
      };
    } else {
      let entry = manifest.entries.get(file);
      if (!entry) {
        entry = { file };
        manifest.data.entries.push(entry);
      }
      entry.promotedTo = targetPath;
      entry.promotedBranch = branch;
      entry.promotedCommit = commit;
      entry.promotedAt = nowIso;
    }
    commitJson(stageJson(root, `${dir}/manifest.json`, manifest.data));
    return { manifestUpdated: true };
  });
}

const verdictValues = new Set(["PASS", "NEEDS_REVIEW", "REJECTED", "REMOVED", "REDO"]);
// Accept legacy manifest statuses on write so undo restores them losslessly while still rejecting invalid values.
const legacyVerdictValues = new Set(["WIP", "APPROVED", "FAIL"]);
const isValidVerdict = (verdict) => verdict === null || verdictValues.has(verdict) || legacyVerdictValues.has(verdict);

function safeFailurePath(raw) {
  if (typeof raw !== "string") return "";
  return raw.slice(0, 300);
}

function safeFailureSource(raw) {
  if (typeof raw !== "string") return "";
  return raw.slice(0, 40);
}

function classifyItemError(error) {
  const code = error?.code;
  if (code === "ENOENT") return "file not found";
  if (code === "EACCES" || code === "EPERM") return "not readable";
  if (error?.message === "Metadata too large") return "metadata too large";
  if (error instanceof SyntaxError || error?.message === "Invalid manifest" || error?.message === "Invalid verdicts" || error?.message === "Invalid metadata path") {
    return "metadata unreadable";
  }
  return "invalid or missing asset";
}

async function updateAssetBatch(home, cwd, { project, items, verdict: defaultVerdict }) {
  requireValid(Array.isArray(items) && items.length > 0 && items.length <= MAX_MUTATION_ITEMS);
  const unitQueues = new Map();
  const budget = { remaining: MANIFEST_BUDGET };
  const stateCache = { ready: false, root: null, data: null, error: null };
  let stateChanged = false;
  const stateItems = [];
  const generatedRootCache = { ready: false, root: null, error: null };
  const scratchRootCache = { ready: false, root: null, error: null };
  const failed = [];
  let succeededCount = 0;

  const ensureState = () => {
    if (!stateCache.ready) {
      stateCache.ready = true;
      try {
        const root = mutationRoot(home, "generated", project, true);
        const data = readVerdicts(root);
        stateCache.root = root;
        stateCache.data = data;
      } catch (err) {
        stateCache.error = classifyItemError(err);
      }
    }
    return stateCache;
  };

  const failItem = (item, error, index) => {
    failed.push({
      ...(typeof index === "number" ? { index } : {}),
      source: safeFailureSource(item?.source),
      path: safeFailurePath(item?.path),
      error,
    });
  };

  // Validate each item independently with the same confinement checks so a bad
  // or missing item never prevents the rest of the batch from applying.
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (!item || typeof item !== "object") {
      failItem(item, "invalid item", index);
      continue;
    }
    const { source, path } = item;
    const verdict = item.verdict === undefined ? defaultVerdict : item.verdict;
    if (!isValidVerdict(verdict)) {
      failItem(item, "invalid status", index);
      continue;
    }
    if (!["project", "scratch", "generated"].includes(source)) {
      failItem(item, "invalid source", index);
      continue;
    }
    let root;
    try {
      if (source === "project") root = cwd;
      else if (source === "generated") {
        if (!generatedRootCache.ready) {
          generatedRootCache.ready = true;
          try { generatedRootCache.root = mutationRoot(home, "generated", project); }
          catch (err) { generatedRootCache.error = classifyItemError(err); }
        }
        if (generatedRootCache.error) { failItem(item, generatedRootCache.error, index); continue; }
        root = generatedRootCache.root;
      } else {
        if (!scratchRootCache.ready) {
          scratchRootCache.ready = true;
          try { scratchRootCache.root = mutationRoot(home, "scratch", project); }
          catch (err) { scratchRootCache.error = classifyItemError(err); }
        }
        if (scratchRootCache.error) { failItem(item, scratchRootCache.error, index); continue; }
        root = scratchRootCache.root;
      }
      if (source === "generated") {
        requireValid(safeMedia(path));
        const [lane, unit, ...fileParts] = path.split("/");
        const relFile = fileParts.length ? posix.normalize(fileParts.join("/").replaceAll("\\", "/")) : "";
        const canUseManifest = Boolean(fileParts.length && relFile !== "gallery.png" && safeMedia(relFile));
        if (!canUseManifest) {
          const stat = mediaStat(root, path);
          if (!stat) { failItem(item, "file not found", index); continue; }
          const sc = ensureState();
          if (sc.error) { failItem(item, sc.error, index); continue; }
          const state = sc.data;
          const key = "generated:" + path;
          if (verdict === null) {
            if (key in state) {
              delete state[key];
              stateChanged = true;
              stateItems.push({ item, index });
            } else {
              succeededCount++;
            }
          } else if (state[key] !== verdict) {
            state[key] = verdict;
            stateChanged = true;
            stateItems.push({ item, index });
          } else {
            succeededCount++;
          }
          continue;
        }
        const dir = lane + "/" + unit;
        if (!unitQueues.has(dir)) unitQueues.set(dir, { root, lane, unit, dir, entries: [] });
        unitQueues.get(dir).entries.push({ item, index, path, relFile, verdict });
      } else {
        const stat = mediaStat(root, path);
        if (!stat) { failItem(item, "file not found", index); continue; }
        const sc = ensureState();
        if (sc.error) { failItem(item, sc.error, index); continue; }
        const state = sc.data;
        const key = source + ":" + path;
        if (verdict === null) {
          if (key in state) {
            delete state[key];
            stateChanged = true;
            stateItems.push({ item, index });
          } else {
            succeededCount++;
          }
        } else if (state[key] !== verdict) {
          state[key] = verdict;
          stateChanged = true;
          stateItems.push({ item, index });
        } else {
          succeededCount++;
        }
      }
    } catch (err) {
      failItem(item, classifyItemError(err), index);
    }
  }

  // Serialize each generated unit's manifest read-modify-write under .manifest.lock in sorted order.
  for (const dir of [...unitQueues.keys()].sort()) {
    const queue = unitQueues.get(dir);
    try {
      await withUnitManifestLock(queue.root, dir, (locked) => {
        if (!locked) {
          for (const { item, index } of queue.entries) failItem(item, "file not found", index);
          return;
        }
        let manifest;
        try {
          const loaded = manifestFor(queue.root, dir, budget);
          manifest = loaded ?? { data: { lane: queue.lane, unit: queue.unit, entries: [] }, entries: new Map(), unit: queue.unit, lane: queue.lane };
        } catch (err) {
          const reason = classifyItemError(err);
          for (const { item, index } of queue.entries) failItem(item, reason, index);
          return;
        }
        let changed = false;
        let unchangedCount = 0;
        const appliedItems = [];
        for (const { item, index, path, relFile, verdict } of queue.entries) {
          let stat;
          try {
            stat = mediaStat(queue.root, path);
          } catch (err) {
            failItem(item, classifyItemError(err), index);
            continue;
          }
          let entry = manifest.entries.get(relFile);
          if (!entry) {
            if (!stat) { failItem(item, "file not found", index); continue; }
            if (verdict === null) {
              unchangedCount++;
              continue;
            }
            entry = { file: relFile };
            manifest.data.entries.push(entry);
            manifest.entries.set(relFile, entry);
          } else if (!stat && entry.pruned !== true) {
            failItem(item, "file not found", index);
            continue;
          }
          if (verdict === null) {
            if ("verdict" in entry) {
              delete entry.verdict;
              changed = true;
              appliedItems.push({ item, index });
            } else {
              unchangedCount++;
            }
          } else if (entry.verdict !== verdict) {
            entry.verdict = verdict;
            changed = true;
            appliedItems.push({ item, index });
          } else {
            unchangedCount++;
          }
        }
        succeededCount += unchangedCount;
        if (!changed) return;
        let staged;
        try {
          staged = stageJson(queue.root, dir + "/manifest.json", manifest.data);
          commitJson(staged);
          staged = undefined;
          succeededCount += appliedItems.length;
        } catch (err) {
          if (staged) discardTemp(staged.tmp);
          const reason = classifyItemError(err);
          for (const { item, index } of appliedItems) failItem(item, reason, index);
        }
      }, { optional: true });
    } catch (err) {
      const reason = classifyItemError(err);
      for (const { item, index } of queue.entries) failItem(item, reason, index);
    }
  }

  if (stateChanged && stateCache.root && stateCache.data) {
    let staged;
    try {
      staged = stageJson(stateCache.root, STATE, stateCache.data);
      commitJson(staged);
      staged = undefined;
      succeededCount += stateItems.length;
    } catch (err) {
      if (staged) discardTemp(staged.tmp);
      const reason = classifyItemError(err);
      for (const { item, index } of stateItems) failItem(item, reason, index);
    }
  }

  if (succeededCount === 0 && failed.length > 0) {
    return { ok: false, error: "Could not update these pictures.", failed };
  }
  return { ok: true, updatedCount: succeededCount, ...(failed.length ? { failed } : {}) };
}

async function updateAsset(home, cwd, action, body) {
  const { project, source, path, pinned, verdict } = body;
  if (action === "status" && Array.isArray(body?.items)) return updateAssetBatch(home, cwd, body);
  if (action === "pin") requireValid(source === "generated" && typeof pinned === "boolean");
  else requireValid(action === "status" && isValidVerdict(verdict));
  requireValid(["project", "scratch", "generated"].includes(source));
  const root = source === "project" ? cwd : mutationRoot(home, source, project);
  if (source === "generated") {
    const [lane, unit, ...fileParts] = path.split("/");
    const relFile = fileParts.length ? posix.normalize(fileParts.join("/").replaceAll("\\", "/")) : "";
    const canUseManifest = Boolean(fileParts.length && relFile !== "gallery.png" && safeMedia(relFile));
    if (!canUseManifest) {
      const stat = mediaStat(root, path);
      requireValid(action === "status" && stat);
      const stateRoot = mutationRoot(home, "generated", project, true);
      const state = readVerdicts(stateRoot);
      const key = "generated:" + path;
      if (verdict === null) delete state[key];
      else state[key] = verdict;
      commitJson(stageJson(stateRoot, STATE, state));
      return { ok: true };
    }
    const dir = lane + "/" + unit;
    await withUnitManifestLock(root, dir, () => {
      const stat = mediaStat(root, path);
      const loaded = manifestFor(root, dir);
      const manifest = loaded ?? { data: { lane, unit, entries: [] }, entries: new Map(), unit, lane };
      let entry = manifest.entries.get(relFile);
      if (!entry) {
        requireValid(stat);
        if (action === "status" && verdict === null) return;
        entry = { file: relFile };
        manifest.data.entries.push(entry);
        manifest.entries.set(relFile, entry);
      } else {
        requireValid(stat || entry.pruned === true);
      }
      if (action === "pin") entry.pinned = pinned;
      else if (verdict === null) delete entry.verdict;
      else entry.verdict = verdict;
      commitJson(stageJson(root, dir + "/manifest.json", manifest.data));
    });
  } else {
    const stat = mediaStat(root, path);
    requireValid(stat);
    const stateRoot = mutationRoot(home, "generated", project, true);
    const state = readVerdicts(stateRoot);
    const key = source + ":" + path;
    if (verdict === null) delete state[key];
    else state[key] = verdict;
    commitJson(stageJson(stateRoot, STATE, state));
  }
  return { ok: true };
}

async function pruneAssets(home, { project, items }) {
  requireValid(Array.isArray(items) && items.length > 0 && items.length <= MAX_MUTATION_ITEMS);
  const prepared = [];
  const lockMap = new Map();
  for (const { source, path } of items) {
    requireValid(source === "generated" || source === "scratch");
    const root = mutationRoot(home, source, project);
    requireValid(!lstatSync(join(root, ".git"), { throwIfNoEntry: false }));
    requireValid(safeMedia(path));
    if (source === "generated") {
      const [lane, unit, ...file] = path.split("/");
      if (file.length) {
        const dir = lane + "/" + unit;
        const key = `${root}\0${dir}`;
        if (!lockMap.has(key)) lockMap.set(key, { key, root, dir });
      }
    }
    prepared.push({ source, root, path });
  }

  return withUnitManifestLocks(lockMap.values(), async (unlockedKeys) => {
    const files = new Map();
    const units = new Map();
    const budget = { remaining: MANIFEST_BUDGET };
    // Preflight the entire batch under unit manifest locks, sharing one parsed manifest per unit.
    for (const { source, root, path } of prepared) {
      const stat = mediaStat(root, path, true);
      if (stat) files.set(join(root, path), { source, root, path, stat });
      if (source !== "generated") continue;
      const [lane, unit, ...file] = path.split("/");
      if (!file.length) continue;
      const dir = lane + "/" + unit;
      if (unlockedKeys.has(`${root}\0${dir}`)) {
        requireValid(!stat);
        continue;
      }
      if (!units.has(dir)) {
        const manifest = manifestFor(root, dir, budget);
        units.set(dir, { root, manifest, prevData: manifest ? structuredClone(manifest.data) : null });
      }
      const record = units.get(dir);
      const entry = record.manifest?.entries.get(file.join("/"));
      requireValid(entry?.pinned !== true);
      if (entry && entry.pruned !== true) {
        entry.pruned = true;
        record.changed = true;
      }
    }

    // Stage all metadata before moving files to trash so size, permission or disk-space
    // failures during writes leave every original file in place.
    const staged = [];
    const committed = [];
    const trashed = [];
    let trashedBytes = 0;
    try {
      for (const [dir, { root, manifest, prevData, changed }] of units) {
        if (changed) {
          const item = stageJson(root, dir + "/manifest.json", manifest.data);
          staged.push({ ...item, root, manifestPath: dir + "/manifest.json", prevData });
        }
      }
      for (const { source, root, path, stat } of files.values()) {
        const current = mediaStat(root, path, true);
        requireValid(
          current && current.ino === stat.ino && current.dev === stat.dev
          && current.size === stat.size && current.mtimeMs === stat.mtimeMs,
        );
        const entry = await moveToTrashEntry(root, path, { source, expectedStat: stat });
        trashed.push({ root, id: entry.id, source });
        trashedBytes += entry.bytes;
      }
      while (staged.length) {
        const item = staged.pop();
        commitJson(item);
        committed.push(item);
      }
    } catch (error) {
      const rollbackErrors = [];
      for (const item of committed.reverse()) {
        try {
          commitJson(stageJson(item.root, item.manifestPath, item.prevData));
        } catch (rbErr) {
          rollbackErrors.push(rbErr);
        }
      }
      for (const entry of trashed.reverse()) {
        try {
          await restoreFromTrashEntry(entry.root, entry.id, { expectedSource: entry.source });
        } catch (rbErr) {
          rollbackErrors.push(rbErr);
        }
      }
      if (rollbackErrors.length > 0) {
        throw new DarkroomTrashError(500, "Prune failed and rollback was incomplete; some files or manifests may need review.");
      }
      throw error;
    } finally {
      for (const { tmp } of staged) discardTemp(tmp);
    }
    return { ok: true, prunedCount: files.size, trashedBytes };
  }, { optional: true });
}

export async function handleDarkroomMutation(req, res, roots, sendJson, readBody, owner) {
  const fail = (status, error) => sendJson(res, status, { ok: false, error });
  if (req.method !== "POST") return fail(405, "method not allowed");
  if (!owner) return fail(403, "owner-only");
  try {
    const body = await readBody(req);
    requireValid(safeProject(body?.project));
    const c = await confineReq(body.cwd, roots);
    if (c.error) return fail(c.status ?? 400, c.error);
    const action = new URL(req.url, "http://x").pathname.split("/").at(-1);
    const home = darkroomHome();
    // Generated manifest edits are serialized via per-unit .manifest.lock.
    const result = action === "prune" ? await pruneAssets(home, body) : await updateAsset(home, c.cwd, action, body);
    return sendJson(res, result?.ok === false ? 400 : 200, result);
  } catch (error) {
    if (isFileLockError(error)) return fail(503, "Darkroom is busy; please try again.");
    if (error instanceof DarkroomTrashError) return fail(error.status, error.message);
    return fail(error.status === 413 ? 413 : 400, "Invalid Darkroom request or inaccessible asset");
  } finally {
    resetDarkroomCache();
  }
}
