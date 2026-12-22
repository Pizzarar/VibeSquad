// Size cap for Node compile caches (idea-3470 block B).
//
// Where they come from: vite (node_modules/vite/bin/vite.js) and rolldown
// (node_modules/rolldown/bin/cli.mjs) call module.enableCompileCache() with no
// dir, so Node writes to path.join(os.tmpdir(), 'node-compile-cache'). Every run
// with its own TMPDIR (each ~/.cache/vs-test-tmp/<unit>, nested mkdtemp dirs,
// and ~/.cache/vibesquad-tmp) gets its own copy, and nobody prunes them.
//
// capCompileCache() finds `node-compile-cache/<node-version-dir>` entries under
// the given roots only, and deletes the oldest (by newest mtime inside) until
// the total is under capBytes. Strict confinement: roots are realpath'd, the
// walk never follows symlinks, and each entry is re-verified right before rm.
// Entries touched within minAgeMs are treated as in use and kept. Any error on
// an entry skips that entry (fail closed). Export only: block A wires triggers.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CACHE_DIR_NAME = 'node-compile-cache';
// Node names its per-version subdir like `v22.23.5-x64-9ac5647c-1000`.
export const VERSION_ENTRY_RE = /^v\d+\.\d+\.\d+-[A-Za-z0-9_]+-[0-9a-f]+(-\d+)?$/;
export const DEFAULT_CAP_BYTES = 2 * 1024 ** 3;
export const DEFAULT_MIN_AGE_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_DEPTH = 5;
const SKIP_WALK = new Set(['node_modules', '.git']);

export function defaultCompileCacheRoots(home = os.homedir()) {
  return [path.join(home, '.cache', 'vibesquad-tmp'), path.join(home, '.cache', 'vs-test-tmp')];
}

export function resolveCapBytes(env = process.env) {
  const raw = env.VS_COMPILE_CACHE_CAP_BYTES;
  if (raw == null || raw === '') return DEFAULT_CAP_BYTES;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_CAP_BYTES;
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// Size and newest mtime of a tree, without following symlinks.
function measure(dir) {
  let bytes = 0;
  let newest = fs.lstatSync(dir).mtimeMs;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const d of fs.readdirSync(cur, { withFileTypes: true })) {
      const p = path.join(cur, d.name);
      const st = fs.lstatSync(p);
      if (st.mtimeMs > newest) newest = st.mtimeMs;
      if (d.isDirectory()) stack.push(p);
      else bytes += st.size;
    }
  }
  return { bytes, newest };
}

function findCacheDirs(root, maxDepth, errors) {
  const out = [];
  const walk = (dir, depth) => {
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { errors.push(`${dir}: ${e.code || e.message}`); return; }
    for (const d of ents) {
      if (!d.isDirectory()) continue; // Dirent type comes from lstat: symlinks are never dirs here
      const p = path.join(dir, d.name);
      if (d.name === CACHE_DIR_NAME) { out.push(p); continue; }
      if (depth < maxDepth && !SKIP_WALK.has(d.name)) walk(p, depth + 1);
    }
  };
  walk(root, 1);
  return out;
}

// True only when `entry` is a real (non-symlink) version dir whose parent is a
// node-compile-cache dir strictly inside one of the realpath'd roots.
export function verifyCacheEntry(entry, realRoots) {
  try {
    const st = fs.lstatSync(entry);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const real = fs.realpathSync(entry);
    if (real !== path.resolve(entry)) return false;
    if (!VERSION_ENTRY_RE.test(path.basename(real))) return false;
    const parent = path.dirname(real);
    if (path.basename(parent) !== CACHE_DIR_NAME) return false;
    return realRoots.some((r) => isInside(parent, r));
  } catch {
    return false;
  }
}

/**
 * @param {{roots?: string[], capBytes?: number, now?: number, minAgeMs?: number,
 *   maxDepth?: number, log?: (line: string, metric: object) => void, dryRun?: boolean}} [opts]
 * @returns {{removed: string[], freedBytes: number, totalBefore: number, totalAfter: number,
 *   kept: number, skippedFresh: number, refused: string[], errors: string[]}}
 */
export function capCompileCache(opts = {}) {
  const capBytes = opts.capBytes ?? resolveCapBytes();
  const now = opts.now ?? Date.now();
  const minAgeMs = opts.minAgeMs ?? DEFAULT_MIN_AGE_MS;
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
  const errors = [];
  const refused = [];
  const realRoots = [];
  for (const r of opts.roots ?? defaultCompileCacheRoots()) {
    try {
      const real = fs.realpathSync(r);
      if (fs.statSync(real).isDirectory()) realRoots.push(real);
    } catch (e) {
      if (e?.code !== 'ENOENT') errors.push(`root ${r}: ${e?.code || e?.message}`);
    }
  }

  const entries = [];
  for (const root of realRoots) {
    for (const cacheDir of findCacheDirs(root, maxDepth, errors)) {
      let names;
      try { names = fs.readdirSync(cacheDir, { withFileTypes: true }); } catch (e) { errors.push(`${cacheDir}: ${e.code || e.message}`); continue; }
      for (const d of names) {
        const p = path.join(cacheDir, d.name);
        if (!d.isDirectory() || !VERSION_ENTRY_RE.test(d.name)) { refused.push(p); continue; }
        try { entries.push({ path: p, ...measure(p) }); } catch (e) { errors.push(`${p}: ${e.code || e.message}`); }
      }
    }
  }

  const totalBefore = entries.reduce((s, e) => s + e.bytes, 0);
  let total = totalBefore;
  const removed = [];
  let freedBytes = 0;
  let skippedFresh = 0;
  entries.sort((a, b) => a.newest - b.newest);
  for (const e of entries) {
    if (total <= capBytes) break;
    if (now - e.newest < minAgeMs) { skippedFresh++; continue; }
    if (!verifyCacheEntry(e.path, realRoots)) { refused.push(e.path); continue; }
    if (!opts.dryRun) {
      try { fs.rmSync(e.path, { recursive: true, force: false }); } catch (err) { errors.push(`rm ${e.path}: ${err?.code || err?.message}`); continue; }
    }
    removed.push(e.path);
    freedBytes += e.bytes;
    total -= e.bytes;
  }

  const result = { removed, freedBytes, totalBefore, totalAfter: total, kept: entries.length - removed.length, skippedFresh, refused, errors };
  const gb = (n) => (n / 1024 ** 3).toFixed(2);
  opts.log?.(
    `compile-cache-cap: removed ${removed.length} dirs, freed ${gb(freedBytes)} GB, total ${gb(totalBefore)} -> ${gb(total)} GB (cap ${gb(capBytes)} GB${opts.dryRun ? ', dry run' : ''})`,
    { metric: 'compile-cache-cap', removed: removed.length, freedBytes, totalBefore, totalAfter: total, capBytes, skippedFresh, refused: refused.length, errors: errors.length },
  );
  return result;
}
