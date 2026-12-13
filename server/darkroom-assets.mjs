import { closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, posix, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { confineReq, fsMime, isMediaPath, setFileReadHeaders } from "./file-search.mjs";

const MAX_ITEMS = 2000;
const MAX_VISITS = 20_000;
const MAX_DEPTH = 32;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const TTL = 30_000;
const cache = new Map();
export const resetDarkroomCache = () => cache.clear();

const blocked = new Set([".registry", ".trash", ".git", "node_modules"]);
const safeSegment = (s) => !!s && !/[/\\:\p{Cc}]/u.test(s) && !/[. ]$/.test(s) && !blocked.has(s.toLowerCase());
const safeProject = (s) => safeSegment(s) && !s.startsWith(".") && !s.includes("..") && s === s.trim();

// Each anchor is trusted (configured home or confined cwd). Disallow redirected
// source roots as well as links within them, including links to sibling projects.
function sourceRoot([anchor, ...parts]) {
  const expected = join(realpathSync(anchor), ...parts);
  if (realpathSync(expected) !== expected) return null;
  return expected;
}

function confinedStat(root, path) {
  const target = join(root, path);
  const stat = lstatSync(target);
  const real = realpathSync(target);
  if (!real.startsWith(root + sep) || real !== target) return null;
  return stat;
}

// Open only regular files, then verify the descriptor before reading any bytes.
function openFile(root, path) {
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

function manifestFor(root, dir, budget) {
  let opened;
  try {
    opened = openFile(root, dir + "/manifest.json");
    if (!opened) return;
    if (opened.stat.size > Math.min(MAX_MANIFEST_BYTES, budget.remaining)) {
      budget.truncated = true;
      return;
    }
    budget.remaining -= opened.stat.size;
    const manifest = JSON.parse(readFileSync(opened.fd, "utf8"));
    if (!Array.isArray(manifest?.entries)) return;
    const entries = new Map();
    for (const entry of manifest.entries) {
      if (typeof entry?.file !== "string") continue;
      const file = posix.normalize(entry.file.replaceAll("\\", "/"));
      if (file !== "gallery.png") entries.set(file, entry);
    }
    return { entries, unit: string(manifest.unit), lane: string(manifest.lane), kind: string(manifest.kind) };
  } catch {
    // A missing, malformed or partially written manifest never hides the media.
  } finally {
    if (opened) closeSync(opened.fd);
  }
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
    round: Number.isInteger(entry.round) ? entry.round : undefined,
    kind: string(entry.kind) ?? manifest.kind,
    tags: Array.isArray(entry.tags) ? entry.tags.filter((tag) => typeof tag === "string") : undefined,
    prompt: string(entry.prompt), agent: string(entry.agent), provider: string(entry.provider),
    model: string(entry.model), verdict: string(entry.verdict), palette: string(entry.palette),
    promotedTo: string(entry.promotedTo) ?? string(entry.canonPath), ts: string(entry.ts),
  };
}

async function buildIndex(sources) {
  const items = [];
  const counts = { generated: 0, scratch: 0, repoScratch: 0 };
  const budget = { remaining: 16 * 1024 * 1024, truncated: false };
  let visits = 0;
  const full = () => items.length >= MAX_ITEMS || visits > MAX_VISITS;

  async function walk(source, root, dir = "", depth = 0, manifest) {
    if (depth > MAX_DEPTH) {
      budget.truncated = true;
      return;
    }
    if (source === "generated" && depth === 2) manifest = manifestFor(root, dir, budget);
    const entries = await opendir(join(root, dir));
    for await (const entry of entries) {
      if (++visits > MAX_VISITS) return;
      const name = entry.name;
      if (!safeSegment(name) || entry.isSymbolicLink()) continue;
      const path = dir ? dir + "/" + name : name;
      try {
        if (entry.isDirectory()) {
          if (confinedStat(root, path)?.isDirectory()) await walk(source, root, path, depth + 1, manifest);
        } else if (entry.isFile() && isMediaPath(name)) {
          const stat = confinedStat(root, path);
          if (!stat?.isFile()) continue;
          const fields = source === "generated" ? metadata(path, manifest) : { unit: dir.split("/")[0] || undefined };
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
      if (root) await walk(source, root);
    } catch {
      // All three roots are optional.
    }
  }
  items.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  return { items, counts, truncated: full() || budget.truncated };
}

function indexFor(sources) {
  const key = JSON.stringify([...sources]);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.index;
  cache.delete(key);
  if (cache.size >= 8) cache.delete(cache.keys().next().value);
  const index = buildIndex(sources);
  cache.set(key, { at: Date.now(), index });
  return index;
}

export async function handleDarkroomAssets(req, res, roots, sendJson, {
  vibesquadHome = process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad"),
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
  if (url.pathname === "/__vibesquad/darkroom/generated") return sendJson(res, 200, await indexFor(sources));

  const parts = sources.get(params.get("source"));
  if (!parts) return fail(400, "invalid source");
  const path = params.get("path");
  if (!path || !path.split("/").every(safeSegment) || !isMediaPath(path)) return fail(403, "invalid media path");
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
