// B1 (PLAN_TRY_FIRST_1221): Try state recovery.
// Snapshot a project's save/state dir, fork it into a Try, restore the Try's progress
// as a *parallel* save. Invariant: no code path writes into the original save dir.
//
// Path confinement: every mutation goes through makeGuard. A guarded op opens the parent
// dir, resolves *that open dir* (Linux: /proc/self/fd/N, so a symlink swapped in after the
// check cannot redirect the op), compares whole path components against the save dir, and
// then mutates through the bound fd path. Files are created exclusively (O_EXCL|O_NOFOLLOW),
// never truncated. Removals only touch inodes this operation created.
//
// Atomic publication: copies land in a `.partial-*` staging dir created by this operation.
// Everything (hash checks, original-unchanged check, manifest/report) is settled before
// publication; dirs are published no-replace (exclusive claim + rename onto the empty claim),
// files via exclusive temp + link() (fails if the name exists). Restore publishes its report
// before the parallel save, so a save never appears without its equivalence result.
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, constants as FS, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, readlinkSync, realpathSync as realpathSyncFs, renameSync, rmSync, rmdirSync,
  statSync, unlinkSync, writeSync, fsyncSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export const TRY_STATE_VERSION = 1;
const MANIFEST = "try-state-manifest.json";
const DATA = "data";
const PARTIAL = ".partial-";
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const BIND = process.platform === "linux" && existsSync("/proc/self/fd");
const CLAIM_PUBLISH = process.platform !== "win32";
const O_NOFOLLOW = FS.O_NOFOLLOW ?? 0;
// Every canonicalization goes through the OS realpath (realpath(3) / GetFinalPathNameByHandle).
// Node's JS realpathSync joins a stored link target with path.resolve, collapsing `..` lexically
// before inner symlinks are followed, so `link -> inner/..` (inner a symlink) names a different dir
// than the kernel opens; the guard would then protect the wrong dir (review rn-85baf6af55fa H1).
const realpathSync = (p) => realpathSyncFs.native(p);

export class TryStateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "TryStateError";
    this.code = code;
  }
}

const lexists = (p) => { try { lstatSync(p); return true; } catch { return false; } };

/**
 * Canonical path, resolved in *filesystem* order (as the kernel would): each existing component is
 * followed through symlinks before a later `..` applies, so `link/../save` means `<link target>/../save`,
 * not the lexical `./save`. The not-yet-existing tail is appended as plain names; a `..` after a missing
 * component is refused (the fs would ENOENT, while path.resolve would silently collapse it).
 * Callers canonicalize every root once at entry and use only the result for guard checks and fs ops.
 */
export function canonical(p) {
  if (typeof p !== "string" || !p || p.includes("\0")) throw new TryStateError("BAD_PATH", `bad path: ${JSON.stringify(p)}`);
  const raw = isAbsolute(p) ? p : `${process.cwd()}${sep}${p}`;
  // path.parse gives the whole root: `/`, `C:\\`, or a UNC share `\\\\server\\share\\` (splitting on
  // separators would read a UNC path's empty first part as the current drive root; rn-caefca1c339a).
  const { root } = parse(raw);
  const parts = raw.slice(root.length).split(process.platform === "win32" ? /[\\/]+/ : "/");
  let cur = realpathSync(root);
  const tail = [];
  for (const c of parts) {
    if (c === "" || c === ".") continue;
    if (tail.length) {
      if (c === "..") throw new TryStateError("BAD_PATH", `\`..\` after a missing component in ${p}`);
      tail.push(c);
      continue;
    }
    if (c === "..") { cur = dirname(cur); continue; } // cur is already symlink-free
    const next = join(cur, c);
    if (!lexists(next)) { tail.push(c); continue; }
    if (!lstatSync(next).isSymbolicLink()) { cur = next; continue; }
    try { cur = realpathSync(next); } catch { throw new TryStateError("BAD_PATH", `dangling symlink ${next} in ${p}`); }
  }
  return tail.length ? join(cur, ...tail) : cur;
}

/** Whole-component containment: `save/..foo` is under `save`; `save/../x` is not. */
export function isAtOrUnder(child, parent) {
  const rel = relative(parent, child);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== "..";
}

// ---- Containment by file identity, not path strings (review rn-caefca1c339a: 8.3 aliases, case,
// UNC and symlink/bind spellings all defeated string compares in r2..r4). The save root is pinned
// once as (dev, ino); a target is "in" the root if it or any existing ancestor *is* that inode, and
// "around" it if the target is the root or one of the root's ancestor inodes.
// Win32 fallback: when the fs reports ino 0 (some FAT/network volumes) identity is meaningless, so
// both sides go through native realpath (GetFinalPathNameByHandle: long names, true case, UNC) and
// compare case-insensitively as whole components.
const WIN = process.platform === "win32";
const bstat = (p) => { try { return statSync(p, { bigint: true }); } catch { return null; } };
const fold = (p) => (WIN ? p.toLowerCase() : p);

/** Pin the save root's identity (and its ancestors') once, at entry. */
export function rootIdentity(saveDir) {
  const real = canonical(saveDir);
  const st = bstat(real);
  const byPath = !st || st.ino === 0n;
  const ancestors = [];
  for (let cur = dirname(real), prev = real; cur !== prev; prev = cur, cur = dirname(cur)) {
    const a = bstat(cur);
    if (a && a.ino !== 0n) ancestors.push({ dev: a.dev, ino: a.ino });
  }
  return { real, id: byPath ? null : { dev: st.dev, ino: st.ino }, ancestors, byPath };
}
const same = (st, id) => !!st && !!id && st.dev === id.dev && st.ino === id.ino;
const realOrSelf = (p) => { try { return realpathSync(p); } catch { return p; } };
/** Nearest existing ancestor through native realpath, missing tail re-appended (win32 fallback). */
function realLoose(p) {
  const tail = [];
  let cur = resolve(p);
  for (;;) {
    if (lexists(cur)) return join(realOrSelf(cur), ...tail);
    const up = dirname(cur);
    if (up === cur) return join(cur, ...tail);
    tail.unshift(basename(cur));
    cur = up;
  }
}

/** True if `target` is the save root or would land inside it, however it is spelled. */
export function refersIntoRoot(R, target) {
  if (R.byPath) return isAtOrUnder(fold(realLoose(target)), fold(R.real));
  for (let cur = resolve(target), prev = null; cur !== prev; prev = cur, cur = dirname(cur)) {
    const st = bstat(cur); // follows symlinks: an aliasing link resolves to the inode the kernel walks
    if (same(st, R.id)) return true;
  }
  return false;
}

/** True if `target` is the save root or an ancestor of it (renaming/removing it would move the save). */
export function containsRoot(R, target) {
  if (R.byPath) return isAtOrUnder(fold(R.real), fold(realLoose(target)));
  const st = bstat(target);
  if (!st) return false;
  return same(st, R.id) || R.ancestors.some((a) => same(st, a));
}

/** Throws WRITE_INTO_ORIGINAL if `target` is the save dir, inside it, or contains it. */
export function assertOutsideSaveDir(saveDir, target, R = rootIdentity(saveDir)) {
  const t = canonical(target);
  if (refersIntoRoot(R, t)) {
    throw new TryStateError("WRITE_INTO_ORIGINAL", `refusing to write into original save dir: ${t} is ${R.real} or under it`);
  }
  if (containsRoot(R, t)) {
    throw new TryStateError("WRITE_INTO_ORIGINAL", `refusing target that contains the original save dir: ${R.real} is under ${t}`);
  }
}

const identOf = (st) => ({ dev: st.dev, ino: st.ino });
const sameIdent = (st, id) => !!id && st.dev === id.dev && st.ino === id.ino;

/**
 * The only place that mutates the filesystem. Each op is bound to a verified parent dir.
 * `within` (optional real path) additionally confines the op to a subtree (the staging dir).
 * `hooks.beforeMutate(op, path)` runs after verification, right before the mutation (test seam).
 */
function makeGuard(saveDir, hooks = {}) {
  const R = rootIdentity(saveDir); // once, at entry; identity, not spelling
  const refuse = (msg) => { throw new TryStateError("WRITE_INTO_ORIGINAL", msg); };
  const verify = (real, { around = false, within } = {}) => {
    if (refersIntoRoot(R, real)) refuse(`blocked write into original save dir: ${real}`);
    if (around && containsRoot(R, real)) refuse(`blocked mutation of a dir containing the original save dir: ${real}`);
    // `within` is our own staging dir, spelled by the same resolver as `real`; a mismatch can only refuse.
    if (within && !isAtOrUnder(real, within)) refuse(`blocked write outside this operation's staging dir: ${real}`);
  };
  const leaf = (p) => {
    const b = basename(p);
    if (!b || b === "." || b === "..") throw new TryStateError("BAD_PATH", `bad path component in ${p}`);
    return b;
  };
  const at = (op, p, opts, fn) => {
    const abs = resolve(p);
    const dir = dirname(abs);
    const name = leaf(abs);
    if (!BIND) {
      // Residual (review rn-876eda42df31 L2, carded as hardening by Hub49): off Linux the op is not
      // fd-bound, and on any platform an ancestor above the verified parent can still be renamed or
      // symlink-swapped by a hostile local process after verification. Threat model is a local
      // single-user box where agents do not race the fs; the canonical-at-entry roots cover misconfig.
      const real = realpathSync(dir);
      verify(join(real, name), opts);
      hooks.beforeMutate?.(op, abs);
      const out = fn(join(dir, name));
      if (realpathSync(dir) !== real) refuse(`parent dir moved during ${op}: ${dir}`);
      return out;
    }
    const fd = openSync(dir, FS.O_RDONLY | FS.O_DIRECTORY);
    try {
      verify(join(readlinkSync(`/proc/self/fd/${fd}`), name), opts);
      hooks.beforeMutate?.(op, abs);
      return fn(`/proc/self/fd/${fd}/${name}`);
    } finally { closeSync(fd); }
  };
  function mkdir(p, opts) {
    return at("mkdir", p, opts, (q) => { mkdirSync(q); return identOf(lstatSync(q)); });
  }
  function ensureDir(p) {
    const abs = resolve(p);
    const missing = [];
    for (let cur = abs; !lexists(cur); cur = dirname(cur)) {
      missing.unshift(cur);
      if (dirname(cur) === cur) break;
    }
    for (const d of missing) {
      try { mkdir(d); } catch (e) { if (e.code !== "EEXIST") throw e; }
    }
    verify(realpathSync(abs));
    if (!statSync(abs).isDirectory()) throw new TryStateError("NOT_A_DIR", `not a directory: ${abs}`);
  }
  /** Create a subdir (or accept one this op already made) inside `within`; never a symlink. */
  function subdir(p, within) {
    try { mkdir(p, { within }); } catch (e) { if (e.code !== "EEXIST") throw e; }
    const st = lstatSync(p);
    if (!st.isDirectory()) throw new TryStateError("BAD_PATH", `staging subdir replaced: ${p}`);
  }
  function writeNew(p, data, opts) {
    return at("write", p, opts, (q) => {
      const fd = openSync(q, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | O_NOFOLLOW, 0o666);
      try {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        for (let off = 0; off < buf.length;) off += writeSync(fd, buf, off, buf.length - off);
        fsyncSync(fd);
        return identOf(fstatSync(fd));
      } finally { closeSync(fd); }
    });
  }
  function link(src, dest) {
    at("link", src, {}, (qs) => at("link", dest, {}, (qd) => linkSync(qs, qd)));
  }
  function rename(src, dest) {
    at("rename", src, { around: true }, (qs) => at("rename", dest, {}, (qd) => renameSync(qs, qd)));
  }
  /** Remove `p` only if it is still the inode this operation created. */
  function removeOwn(p, id, { recursive = false } = {}) {
    return at("rm", p, { around: true }, (q) => {
      let st;
      try { st = lstatSync(q); } catch { return false; }
      if (!sameIdent(st, id)) return false;
      if (recursive) rmSync(q, { recursive: true, force: true });
      else if (st.isDirectory()) rmdirSync(q);
      else unlinkSync(q);
      return true;
    });
  }
  return { mkdir, ensureDir, subdir, writeNew, link, rename, removeOwn };
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function walk(root) {
  const files = [];
  const dirs = [];
  const skipped = [];
  const visit = (abs, rel) => {
    for (const name of readdirSync(abs).sort()) {
      const a = join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(a);
      if (st.isSymbolicLink()) skipped.push({ path: r, reason: "symlink" });
      else if (st.isDirectory()) { dirs.push(r); visit(a, r); }
      else if (st.isFile()) files.push(r);
      else skipped.push({ path: r, reason: "special" });
    }
  };
  visit(root, "");
  return { files, dirs, skipped };
}

/** Digest over files (path+hash) and every directory (so empty dirs count). */
function digestOf(entries, dirs) {
  const h = createHash("sha256");
  for (const e of entries) h.update(`${e.path}\0${e.sha256}\n`);
  for (const d of dirs) h.update(`${d}/\0dir\n`);
  return h.digest("hex");
}

/**
 * Hash every regular file under `dir` (read-only) and list every subdirectory (`dirs`, so empty dirs
 * are part of the state). Symlinks/special files are listed in `skipped`, never followed.
 */
export function hashStateDir(dir) {
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) throw new TryStateError("NO_STATE_DIR", `not a directory: ${dir}`);
  const { files, dirs, skipped } = walk(dir);
  const entries = files.map((p) => {
    const buf = readFileSync(join(dir, ...p.split("/")));
    return { path: p, size: buf.length, sha256: sha256(buf) };
  });
  return { files: entries, dirs, skipped, digest: digestOf(entries, dirs) };
}

/** True when `dir` still hashes to `digest`. */
export function verifyUnchanged(dir, digest) {
  return hashStateDir(dir).digest === digest;
}

const cleanLabel = (label, dflt) => String(label || dflt).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 40);
const newId = (label) => `${cleanLabel(label, "snap")}-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;

/** Relative path components; refuses empty, `.`, `..`, absolute, NUL (and `\` / `:` on Windows). */
function relParts(p) {
  const parts = typeof p === "string" ? p.split("/") : [];
  const bad = !parts.length || parts.some((c) => !c || c === "." || c === ".." || c.includes("\0")
    || (process.platform === "win32" && /[\\:]/.test(c)));
  if (bad) throw new TryStateError("BAD_PATH", `unsafe relative path: ${JSON.stringify(p)}`);
  return parts;
}

function makeStaging(guard, parent, stem) {
  const path = join(parent, `${PARTIAL}${stem}-${randomBytes(4).toString("hex")}`);
  const id = guard.mkdir(path);
  return { path, id, real: realpathSync(path) };
}

/**
 * Copy inventory `entries` (each with its verified sha256) from `srcDir` into `staging/<dataSub>`.
 * Bytes are re-hashed as they are read; a mismatch throws `changedCode` (the source moved under us).
 */
function copyInto({ guard, staging, srcDir, entries, dirs, transform, onFile, dataSub, changedCode }) {
  const base = dataSub ? join(staging.path, dataSub) : staging.path;
  if (dataSub) guard.subdir(base, staging.real);
  // Recreate every dir first (walk order is parent-before-child), so empty dirs survive.
  for (const rel of dirs) guard.subdir(join(base, ...relParts(rel)), staging.real);
  const out = [];
  let i = 0;
  for (const e of entries) {
    const parts = relParts(e.path);
    const buf = readFileSync(join(srcDir, ...parts));
    if (sha256(buf) !== e.sha256) throw new TryStateError(changedCode, `${e.path} changed while copying`);
    const res = transform ? transform(e.path, buf) : { status: "same", data: buf };
    out.push({ path: e.path, ...res });
    if (res.data !== undefined && res.status !== "dropped") {
      let d = base;
      for (const c of parts.slice(0, -1)) { d = join(d, c); guard.subdir(d, staging.real); }
      guard.writeNew(join(d, parts[parts.length - 1]), res.data, { within: staging.real });
    }
    if (onFile) onFile({ index: i++, path: e.path, staging: staging.path });
  }
  return out;
}

/** No-replace dir publication. Throws TARGET_EXISTS if anything is (or appears) at `finalDir`. */
function publishDir(guard, staging, finalDir) {
  const exists = () => new TryStateError("TARGET_EXISTS", `refusing to overwrite existing ${finalDir}`);
  if (!CLAIM_PUBLISH) {
    // Windows: MoveFileEx never replaces an existing directory.
    if (lexists(finalDir)) throw exists();
    try { guard.rename(staging.path, finalDir); } catch (e) {
      if (["EEXIST", "EPERM", "ENOTEMPTY", "EACCES"].includes(e.code)) throw exists();
      throw e;
    }
    return;
  }
  // POSIX: exclusive mkdir claims the name; rename(2) then atomically replaces only our empty
  // claim and fails ENOTEMPTY/ENOTDIR if anything else got there.
  let claim;
  try { claim = guard.mkdir(finalDir); } catch (e) {
    if (e.code === "EEXIST") throw exists();
    throw e;
  }
  try { guard.rename(staging.path, finalDir); } catch (e) {
    try { guard.removeOwn(finalDir, claim); } catch { /* not ours / not empty: leave it */ }
    if (["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(e.code)) throw exists();
    throw e;
  }
}

/** No-replace file publication: exclusive temp, then link() (fails EEXIST). Returns the published inode. */
function publishFile(guard, dest, data) {
  const tmp = join(dirname(dest), `${PARTIAL}${basename(dest)}-${randomBytes(4).toString("hex")}.tmp`);
  const id = guard.writeNew(tmp, data);
  try {
    guard.link(tmp, dest);
    return id;
  } catch (e) {
    if (["ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(e.code)) return guard.writeNew(dest, data); // no hard links: exclusive create
    throw e;
  } finally {
    try { guard.removeOwn(tmp, id); } catch { /* best effort */ }
  }
}

/** Run `fn` with a fresh staging dir; on failure remove only that staging dir (by inode). */
function withStaging(guard, parent, stem, fn) {
  const staging = makeStaging(guard, parent, stem);
  try {
    return fn(staging);
  } catch (err) {
    // A hard crash leaves the `.partial-*` dir; listSnapshots ignores it.
    try { guard.removeOwn(staging.path, staging.id, { recursive: true }); } catch { /* keep the original error */ }
    throw err;
  }
}

const cleanSkips = (list) => {
  if (!Array.isArray(list)) throw new TryStateError("BAD_MANIFEST", "manifest skipped list missing");
  return list.map((s) => ({ path: String(s?.path ?? "?"), reason: String(s?.reason ?? "unknown") }));
};

/**
 * Snapshot `saveDir` into `snapshotRoot/<id>/` (data/ + manifest). Read-only on `saveDir`.
 * @returns {{ id: string, dir: string, manifest: object }}
 */
export function snapshotState({ saveDir: saveIn, snapshotRoot: rootIn, label, onFile, testHooks }) {
  const saveDir = canonical(saveIn);
  const snapshotRoot = canonical(rootIn);
  assertOutsideSaveDir(saveDir, snapshotRoot);
  const guard = makeGuard(saveDir, testHooks);
  const before = hashStateDir(saveDir);
  guard.ensureDir(snapshotRoot);
  const id = newId(label);
  const dir = join(snapshotRoot, id);
  const manifest = withStaging(guard, snapshotRoot, id, (staging) => {
    copyInto({ guard, staging, srcDir: saveDir, entries: before.files, dirs: before.dirs, onFile, dataSub: DATA, changedCode: "SOURCE_CHANGED" });
    const copied = hashStateDir(join(staging.path, DATA));
    if (copied.digest !== before.digest || copied.skipped.length) throw new TryStateError("SOURCE_CHANGED", "save dir changed during snapshot");
    const m = {
      version: TRY_STATE_VERSION, kind: "snapshot", id, label: label ?? null,
      source: saveDir, createdAt: new Date().toISOString(),
      files: before.files, dirs: before.dirs, skipped: before.skipped, digest: before.digest,
    };
    guard.writeNew(join(staging.path, MANIFEST), JSON.stringify(m, null, 2), { within: staging.real });
    if (!verifyUnchanged(saveDir, before.digest)) throw new TryStateError("ORIGINAL_CHANGED", "original save dir changed during snapshot");
    publishDir(guard, staging, dir);
    return m;
  });
  return { id, dir, manifest };
}

function readManifest(dir) {
  const p = join(dir, MANIFEST);
  if (!existsSync(p)) throw new TryStateError("NO_MANIFEST", `no committed manifest in ${dir}`);
  try { return JSON.parse(readFileSync(p, "utf8")); } catch {
    throw new TryStateError("BAD_MANIFEST", `unreadable manifest in ${dir}`);
  }
}

function readSnapshotManifest(dir) {
  const m = readManifest(dir);
  if (m?.kind !== "snapshot" || typeof m.id !== "string" || !ID_RE.test(m.id) || !Array.isArray(m.files) || !Array.isArray(m.dirs) || typeof m.digest !== "string") {
    throw new TryStateError("BAD_MANIFEST", `invalid snapshot manifest in ${dir}`);
  }
  cleanSkips(m.skipped);
  return m;
}

/** Committed snapshots only (staging `.partial-*` dirs from a crash and invalid manifests are ignored). */
export function listSnapshots(snapshotRoot) {
  if (!existsSync(snapshotRoot)) return [];
  const out = [];
  for (const n of readdirSync(snapshotRoot).sort()) {
    if (n.startsWith(PARTIAL)) continue;
    const d = join(snapshotRoot, n);
    if (!existsSync(join(d, MANIFEST))) continue;
    try { const m = readSnapshotManifest(d); out.push({ id: m.id, dir: d, manifest: m }); } catch { /* not a valid snapshot */ }
  }
  return out;
}

/** Hash the snapshot's data and require it to match the manifest exactly (list, bytes, no extras). */
function verifiedInventory(snapshotDir) {
  const m = readSnapshotManifest(snapshotDir);
  const inv = hashStateDir(join(snapshotDir, DATA));
  const sameList = inv.files.length === m.files.length
    && inv.files.every((f, i) => m.files[i]?.path === f.path && m.files[i]?.sha256 === f.sha256 && m.files[i]?.size === f.size)
    && inv.dirs.length === m.dirs.length && inv.dirs.every((d, i) => m.dirs[i] === d);
  if (inv.digest !== m.digest || inv.skipped.length || !sameList) {
    throw new TryStateError("SNAPSHOT_CORRUPT", `snapshot ${m.id} does not match its manifest`);
  }
  return { manifest: m, inv };
}

/** Verify a snapshot's data against its manifest (detects tampering/corruption). */
export function verifySnapshot(snapshotDir) {
  try { verifiedInventory(snapshotDir); return true; } catch (e) {
    if (e.code === "NO_MANIFEST") throw e;
    return false;
  }
}

/**
 * Fork a snapshot into `tryRoot/<id>-fork/data` for a Try to run against. `saveDir` is the protected original.
 * Copies from the verified inventory, never from the manifest's file list.
 * @returns {{ forkDir: string, stateDir: string, manifest: object }}
 */
export function forkState({ snapshotDir: snapIn, tryRoot: rootIn, saveDir: saveIn, onFile, testHooks }) {
  const saveDir = canonical(saveIn);
  const tryRoot = canonical(rootIn);
  const snapshotDir = canonical(snapIn);
  assertOutsideSaveDir(saveDir, tryRoot);
  const guard = makeGuard(saveDir, testHooks);
  const { manifest: snap, inv } = verifiedInventory(snapshotDir);
  guard.ensureDir(tryRoot);
  const forkId = `${snap.id}-fork`;
  const forkDir = join(tryRoot, forkId);
  const manifest = withStaging(guard, tryRoot, forkId, (staging) => {
    copyInto({ guard, staging, srcDir: join(snapshotDir, DATA), entries: inv.files, dirs: inv.dirs, onFile, dataSub: DATA, changedCode: "SNAPSHOT_CORRUPT" });
    const m = {
      version: TRY_STATE_VERSION, kind: "fork", id: forkId, snapshotId: snap.id, source: snap.source,
      createdAt: new Date().toISOString(), baseDigest: inv.digest, skipped: cleanSkips(snap.skipped),
    };
    guard.writeNew(join(staging.path, MANIFEST), JSON.stringify(m, null, 2), { within: staging.real });
    publishDir(guard, staging, forkDir);
    return m;
  });
  return { forkDir, stateDir: join(forkDir, DATA), manifest };
}

/** Skips inherited from the fork's lineage (entries the snapshot could not capture). */
function inheritedSkips(forkDir, forkData) {
  if (forkData === forkDir || !existsSync(join(forkDir, MANIFEST))) return [];
  const m = readManifest(forkDir);
  if (m?.kind !== "fork") throw new TryStateError("BAD_MANIFEST", `invalid fork manifest in ${forkDir}`);
  return cleanSkips(m.skipped ?? []);
}

/**
 * Restore a Try's progress as a parallel save beside the original (never into it).
 * `migrate(path, bytes)` -> { status: 'same'|'migrated'|'partial'|'incompatible'|'dropped', data?, note? }.
 * 'partial'/'incompatible' keep bytes (migrated or as-is) but make the result "not equivalent".
 * Anything skipped (now, or when the snapshot was taken) also makes it "not equivalent".
 * The report `<parallelSaveDir>.try-state.json` is published before the parallel save dir.
 * @returns {{ parallelSaveDir: string, status: 'equivalent'|'not equivalent', equivalent: boolean, reasons: object[], files: object[], originalDigest: string, originalUnchanged: true }}
 */
export function restoreState({ saveDir: saveIn, forkDir: forkIn, targetRoot, label, migrate, onFile, testHooks }) {
  const saveDir = canonical(saveIn);
  const forkDir = canonical(forkIn);
  const root = targetRoot == null ? dirname(saveDir) : canonical(targetRoot);
  const forkData = existsSync(join(forkDir, DATA)) ? join(forkDir, DATA) : forkDir;
  assertOutsideSaveDir(saveDir, forkData);
  const guard = makeGuard(saveDir, testHooks);
  const before = hashStateDir(saveDir);
  const inherited = inheritedSkips(forkDir, forkData);
  const fork = hashStateDir(forkData);
  guard.ensureDir(root);
  const stem = `${basename(saveDir)}.try-${cleanLabel(label, "restore")}`;
  assertOutsideSaveDir(saveDir, join(root, stem));
  const transform = (p, buf) => {
    if (!migrate) return { status: "same", data: buf };
    const r = migrate(p, buf) ?? { status: "same" };
    const status = r.status ?? "same";
    const data = status === "dropped" ? undefined : (r.data ?? buf);
    return { status, data, note: r.note };
  };
  return withStaging(guard, root, stem, (staging) => {
    const files = copyInto({ guard, staging, srcDir: forkData, entries: fork.files, dirs: fork.dirs, transform, onFile, dataSub: "", changedCode: "SOURCE_CHANGED" });
    const reasons = [];
    for (const f of files) {
      if (f.status === "partial" || f.status === "incompatible" || f.status === "dropped") reasons.push({ path: f.path, status: f.status, note: f.note ?? null });
    }
    const seen = new Set(reasons.map((r) => r.path));
    for (const s of [...fork.skipped, ...inherited]) {
      if (seen.has(s.path)) continue;
      seen.add(s.path);
      reasons.push({ path: s.path, status: "skipped", note: s.reason });
    }
    const equivalent = reasons.length === 0;
    // Settle the original check before anything becomes visible.
    if (!verifyUnchanged(saveDir, before.digest)) throw new TryStateError("ORIGINAL_CHANGED", "original save dir changed during restore");
    for (let n = 1; n <= 10000; n++) {
      const finalDir = join(root, `${stem}-${n}`);
      const reportPath = `${finalDir}.try-state.json`;
      if (lexists(finalDir) || lexists(reportPath)) continue;
      assertOutsideSaveDir(saveDir, finalDir);
      const report = {
        version: TRY_STATE_VERSION, kind: "restore", parallelSaveDir: finalDir,
        status: equivalent ? "equivalent" : "not equivalent", equivalent, reasons,
        files: files.map(({ path, status, note }) => ({ path, status, note: note ?? null })),
        originalDigest: before.digest, originalUnchanged: true, createdAt: new Date().toISOString(),
      };
      let reportId;
      try { reportId = publishFile(guard, reportPath, JSON.stringify(report, null, 2)); } catch (e) {
        if (e.code === "EEXIST") continue;
        throw e;
      }
      try { publishDir(guard, staging, finalDir); } catch (e) {
        try { guard.removeOwn(reportPath, reportId); } catch { /* leave a dangling report rather than mask the error */ }
        if (e.code === "TARGET_EXISTS") continue;
        throw e;
      }
      return report;
    }
    throw new TryStateError("TARGET_EXISTS", `no free parallel save name for ${stem}`);
  });
}
