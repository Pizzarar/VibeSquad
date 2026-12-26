import { randomUUID } from "node:crypto";
import {
  closeSync, constants, createReadStream, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { opendir } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, posix, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { confineReq, fsMime, isMediaNoise, isMediaPath, setFileReadHeaders } from "./file-search.mjs";

const MAX_ITEMS = 2000;
const MAX_VISITS = 20_000;
const MAX_DEPTH = 32;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MANIFEST_BUDGET = 16 * 1024 * 1024;
const TTL = 30_000;
const cache = new Map();
export const resetDarkroomCache = () => cache.clear();

const STATE = ".darkroom-state.json";
const blocked = new Set([STATE, "manifest.json", ".registry", ".trash", ".git", "node_modules"]);
const safeSegment = (s) => typeof s === "string" && !!s && !/[/\\:\p{Cc}]/u.test(s) && !/[. ]$/.test(s) && !blocked.has(s.toLowerCase());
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

function metadata(path, manifest) {
  const [lane, unit, ...rest] = path.split("/");
  if (!rest.length) return { lane: unit ? lane : undefined };
  const file = rest.join("/");
  const entry = manifest?.entries.get(file);
  const base = { lane: manifest?.lane ?? lane, unit: manifest?.unit ?? unit, file };
  if (!entry) return base;
  return {
    ...base,
    pinned: typeof entry.pinned === "boolean" ? entry.pinned : undefined,
    pruned: typeof entry.pruned === "boolean" ? entry.pruned : undefined,
    takeLabel: string(entry.takeLabel), layer: string(entry.layer), anchorRef: string(entry.anchorRef),
    round: Number.isInteger(entry.round) ? entry.round : undefined,
    kind: string(entry.kind) ?? manifest.kind, mediaKind: string(entry.mediaKind),
    tags: Array.isArray(entry.tags) ? entry.tags.filter((tag) => typeof tag === "string") : undefined,
    prompt: string(entry.prompt), agent: string(entry.agent), provider: string(entry.provider),
    model: string(entry.model), verdict: string(entry.verdict), palette: string(entry.palette),
    promotedTo: string(entry.promotedTo) ?? string(entry.canonPath), ts: string(entry.ts),
  };
}

async function buildIndex(sources, includeNoise) {
  let verdicts = {};
  const pruned = [];
  const items = [];
  const counts = { generated: 0, scratch: 0, repoScratch: 0 };
  const budget = { remaining: MANIFEST_BUDGET, truncated: false };
  let visits = 0;
  const full = () => items.length >= MAX_ITEMS || visits > MAX_VISITS;

  async function walk(source, root, dir = "", depth = 0, manifest) {
    if (depth > MAX_DEPTH) {
      budget.truncated = true;
      return;
    }
    if (source === "generated" && depth === 2) {
      try {
        manifest = manifestFor(root, dir, budget);
      } catch {
        // A malformed or partially written manifest never hides live media.
      }
      for (const [file, entry] of manifest?.entries ?? []) {
        if (entry.pruned !== true) continue;
        if (pruned.length >= MAX_ITEMS) {
          budget.truncated = true;
          break;
        }
        const path = dir + "/" + file;
        const fields = metadata(path, manifest);
        pruned.push({
          source, path, name: posix.basename(path), ext: extname(path).slice(1).toLowerCase(),
          size: 0, modifiedAt: fields.ts ?? "", ...fields,
        });
      }
    }
    const entries = await opendir(join(root, dir));
    for await (const entry of entries) {
      if (++visits > MAX_VISITS) return;
      const name = entry.name;
      if (!safeSegment(name) || entry.isSymbolicLink()) continue;
      const path = dir ? dir + "/" + name : name;
      try {
        if (entry.isDirectory()) {
          if (!includeNoise && (isMediaNoise(path + "/") || (source !== "generated" && isMediaNoise("scratch/" + path + "/")))) continue;
          if (confinedStat(root, path)?.isDirectory()) await walk(source, root, path, depth + 1, manifest);
        } else if (entry.isFile() && isMediaPath(name)) {
          const stat = confinedStat(root, path);
          if (!stat?.isFile()) continue;
          const fields = source === "generated" ? metadata(path, manifest) : { unit: dir.split("/")[0] || undefined };
          if (fields.pruned) continue; // already indexed from the manifest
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
    if (full()) break;
    try {
      const root = sourceRoot(parts);
      if (root && source === "generated") {
        try { verdicts = readVerdicts(root); } catch { /* optional sidecar */ }
      }
      if (root) await walk(source, root);
    } catch {
      // All three roots are optional.
    }
  }
  // Live media takes priority over history at the shared cap.
  const history = pruned.slice(0, MAX_ITEMS - items.length);
  items.push(...history);
  counts.generated += history.length;
  items.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  return { items, counts, verdicts, truncated: full() || budget.truncated };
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
  if (url.pathname === "/__vibesquad/darkroom/generated") return sendJson(res, 200, await indexFor(sources, params.get("includeNoise") === "1"));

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
function mutationRoot(home, source, project, create = false) {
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

function stageJson(root, path, data) {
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

function commitJson({ tmp, target }) {
  try {
    renameSync(tmp, target);
  } catch (error) {
    discardTemp(tmp);
    throw error;
  }
}

const MANIFEST_LOCK_STALE_MS = 30_000;
const MANIFEST_LOCK_WAIT_MS = 5_000;
const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withUnitManifestLock(root, dir, fn) {
  if (!confinedStat(root, dir)?.isDirectory()) {
    throw new Error("Unit directory is inaccessible");
  }
  const lockPath = join(root, dir, ".manifest.lock");
  const deadline = Date.now() + MANIFEST_LOCK_WAIT_MS;
  let held = null;
  while (!held) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(fd, `${process.pid}\n`);
        held = fstatSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let st;
      try {
        st = lstatSync(lockPath);
      } catch (statErr) {
        if (statErr?.code === "ENOENT") continue;
        throw statErr;
      }
      if (st.isSymbolicLink()) {
        throw new Error("Unit manifest lock path is a symlink");
      }
      if (!st.isFile()) {
        throw new Error("Unit manifest lock path is invalid");
      }
      if (Date.now() - st.mtimeMs > MANIFEST_LOCK_STALE_MS) {
        try { unlinkSync(lockPath); } catch (unlinkErr) {
          if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for unit manifest lock");
      }
      await waitMs(15);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      const cur = lstatSync(lockPath);
      if (cur.isFile() && cur.ino === held.ino && cur.dev === held.dev) unlinkSync(lockPath);
    } catch { /* already gone */ }
  }
}

async function withUnitManifestLocks(unitTargets, fn) {
  const ordered = [...unitTargets].sort((a, b) => a.key.localeCompare(b.key));
  const acquire = (idx) => idx >= ordered.length
    ? fn()
    : withUnitManifestLock(ordered[idx].root, ordered[idx].dir, () => acquire(idx + 1));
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

const verdictValues = new Set(["PASS", "NEEDS_REVIEW", "REJECTED"]);

async function updateAsset(home, cwd, action, { project, source, path, pinned, verdict }) {
  if (action === "pin") requireValid(source === "generated" && typeof pinned === "boolean");
  else requireValid(action === "status" && verdictValues.has(verdict));
  requireValid(["project", "scratch", "generated"].includes(source));
  const root = source === "project" ? cwd : mutationRoot(home, source, project);
  if (source === "generated") {
    const [lane, unit, ...file] = path.split("/");
    requireValid(file.length);
    const dir = lane + "/" + unit;
    await withUnitManifestLock(root, dir, () => {
      const stat = mediaStat(root, path);
      const manifest = manifestFor(root, dir);
      const entry = manifest?.entries.get(file.join("/"));
      requireValid(entry && (stat || entry.pruned === true));
      if (action === "pin") entry.pinned = pinned;
      else entry.verdict = verdict;
      commitJson(stageJson(root, dir + "/manifest.json", manifest.data));
    });
  } else {
    const stat = mediaStat(root, path);
    requireValid(stat);
    const stateRoot = mutationRoot(home, "generated", project, true);
    const state = readVerdicts(stateRoot);
    state[source + ":" + path] = verdict;
    commitJson(stageJson(stateRoot, STATE, state));
  }
  return { ok: true };
}

async function pruneAssets(home, { project, items }) {
  requireValid(Array.isArray(items) && items.length > 0 && items.length <= MAX_ITEMS);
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

  return withUnitManifestLocks(lockMap.values(), () => {
    const files = new Map();
    const units = new Map();
    const budget = { remaining: MANIFEST_BUDGET };
    // Preflight the entire batch under unit manifest locks, sharing one parsed manifest per unit.
    for (const { source, root, path } of prepared) {
      const stat = mediaStat(root, path, true);
      if (stat) files.set(join(root, path), { root, path, stat });
      if (source !== "generated") continue;
      const [lane, unit, ...file] = path.split("/");
      if (!file.length) continue;
      const dir = lane + "/" + unit;
      if (!units.has(dir)) units.set(dir, { root, manifest: manifestFor(root, dir, budget) });
      const record = units.get(dir);
      const entry = record.manifest?.entries.get(file.join("/"));
      requireValid(entry?.pinned !== true);
      if (entry && entry.pruned !== true) {
        entry.pruned = true;
        record.changed = true;
      }
    }

    // Stage all metadata before unlinking so size, permission or disk-space
    // failures during writes leave every original file in place.
    const staged = [];
    let reclaimedBytes = 0;
    try {
      for (const [dir, { root, manifest, changed }] of units) {
        if (changed) staged.push(stageJson(root, dir + "/manifest.json", manifest.data));
      }
      for (const { root, path, stat } of files.values()) {
        const current = mediaStat(root, path, true);
        requireValid(current && current.ino === stat.ino && current.dev === stat.dev);
        unlinkSync(join(root, path));
        reclaimedBytes += current.size;
      }
      while (staged.length) commitJson(staged.pop());
    } finally {
      for (const { tmp } of staged) discardTemp(tmp);
    }
    return { ok: true, prunedCount: files.size, reclaimedBytes };
  });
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
    return sendJson(res, 200, result);
  } catch (error) {
    return fail(error.status === 413 ? 413 : 400, "Invalid Darkroom request or inaccessible asset");
  } finally {
    resetDarkroomCache();
  }
}
