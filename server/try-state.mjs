// B1 (PLAN_TRY_FIRST_1221): Try state recovery.
// Snapshot a project's save/state dir, fork it into a Try, restore the Try's progress
// as a *parallel* save. Invariant: no code path writes into the original save dir.
// Every write goes through guardedWrite/guardedMkdir/guardedRename/guardedRm, which
// refuse any path at or under the protected (original) dir, resolved through symlinks.
// Copies land in a `.partial-*` staging dir and are committed by one rename, so a crash
// mid-copy leaves the original intact and no half-written snapshot/fork/save visible.
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export const TRY_STATE_VERSION = 1;
const MANIFEST = "try-state-manifest.json";
const DATA = "data";
const PARTIAL = ".partial-";

export class TryStateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "TryStateError";
    this.code = code;
  }
}

/** Resolve a path through symlinks; for a not-yet-existing path, resolve its nearest existing ancestor. */
function realish(p) {
  const abs = resolve(p);
  let cur = abs;
  const tail = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
  }
  let base;
  try { base = realpathSync(cur); } catch { base = cur; }
  return tail.length ? join(base, ...tail) : base;
}

function isAtOrUnder(child, parent) {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Throws WRITE_INTO_ORIGINAL if `target` is the save dir, inside it, or contains it. */
export function assertOutsideSaveDir(saveDir, target) {
  const s = realish(saveDir);
  const t = realish(target);
  if (isAtOrUnder(t, s)) {
    throw new TryStateError("WRITE_INTO_ORIGINAL", `refusing to write into original save dir: ${t} is under ${s}`);
  }
  if (isAtOrUnder(s, t)) {
    throw new TryStateError("WRITE_INTO_ORIGINAL", `refusing target that contains the original save dir: ${s} is under ${t}`);
  }
}

function makeGuard(saveDir) {
  const check = (p) => {
    const t = realish(p);
    const s = realish(saveDir);
    if (isAtOrUnder(t, s)) throw new TryStateError("WRITE_INTO_ORIGINAL", `blocked write into original save dir: ${t}`);
  };
  return {
    write(p, data) { check(p); writeFileSync(p, data); },
    mkdir(p) { check(p); mkdirSync(p, { recursive: true }); },
    rename(a, b) { check(a); check(b); renameSync(a, b); },
    rm(p) { check(p); rmSync(p, { recursive: true, force: true }); },
  };
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function walk(root) {
  const files = [];
  const skipped = [];
  const visit = (abs, rel) => {
    for (const name of readdirSync(abs).sort()) {
      const a = join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(a);
      if (st.isSymbolicLink()) skipped.push({ path: r, reason: "symlink" });
      else if (st.isDirectory()) visit(a, r);
      else if (st.isFile()) files.push(r);
      else skipped.push({ path: r, reason: "special" });
    }
  };
  visit(root, "");
  return { files, skipped };
}

function digestOf(entries) {
  const h = createHash("sha256");
  for (const e of entries) h.update(`${e.path}\0${e.sha256}\n`);
  return h.digest("hex");
}

/** Hash every regular file under `dir` (read-only). Symlinks/special files are listed in `skipped`, never followed. */
export function hashStateDir(dir) {
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) throw new TryStateError("NO_STATE_DIR", `not a directory: ${dir}`);
  const { files, skipped } = walk(dir);
  const entries = files.map((p) => {
    const buf = readFileSync(join(dir, ...p.split("/")));
    return { path: p, size: buf.length, sha256: sha256(buf) };
  });
  return { files: entries, skipped, digest: digestOf(entries) };
}

/** True when `dir` still hashes to `digest`. */
export function verifyUnchanged(dir, digest) {
  return hashStateDir(dir).digest === digest;
}

const newId = (label) => `${String(label || "snap").replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 40)}-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;

/** Copy listed files from src to a fresh staging dir, then commit by rename into `finalDir`. */
function stagedCopy({ guard, srcDir, entries, parent, finalDir, transform, onFile, extra, dataSub = DATA }) {
  const staging = join(parent, `${PARTIAL}${basename(finalDir)}-${randomBytes(3).toString("hex")}`);
  guard.mkdir(staging);
  const out = [];
  let i = 0;
  for (const e of entries) {
    const buf = readFileSync(join(srcDir, ...e.path.split("/")));
    const res = transform ? transform(e.path, buf) : { status: "same", data: buf };
    out.push({ path: e.path, ...res });
    if (res.data !== undefined && res.status !== "dropped") {
      const dest = join(staging, dataSub, ...e.path.split("/"));
      guard.mkdir(dirname(dest));
      guard.write(dest, res.data);
    }
    if (onFile) onFile({ index: i++, path: e.path, staging });
  }
  guard.mkdir(join(staging, dataSub));
  if (extra) extra(staging, out);
  if (existsSync(finalDir)) {
    guard.rm(staging);
    throw new TryStateError("TARGET_EXISTS", `refusing to overwrite existing ${finalDir}`);
  }
  guard.rename(staging, finalDir);
  return out;
}

function withCleanup(guard, parent, fn) {
  try {
    return fn();
  } catch (err) {
    // In-process failure: drop our own staging dirs. A hard crash leaves them as `.partial-*`, ignored by listSnapshots.
    if (existsSync(parent)) {
      for (const n of readdirSync(parent)) if (n.startsWith(PARTIAL)) { try { guard.rm(join(parent, n)); } catch { /* keep going */ } }
    }
    throw err;
  }
}

/**
 * Snapshot `saveDir` into `snapshotRoot/<id>/` (data/ + manifest). Read-only on `saveDir`.
 * @returns {{ id: string, dir: string, manifest: object }}
 */
export function snapshotState({ saveDir, snapshotRoot, label, onFile }) {
  assertOutsideSaveDir(saveDir, snapshotRoot);
  const guard = makeGuard(saveDir);
  const before = hashStateDir(saveDir);
  guard.mkdir(snapshotRoot);
  const id = newId(label);
  const dir = join(snapshotRoot, id);
  let manifest;
  withCleanup(guard, snapshotRoot, () => stagedCopy({
    guard, srcDir: saveDir, entries: before.files, parent: snapshotRoot, finalDir: dir, onFile,
    extra: (staging) => {
      const copied = hashStateDir(join(staging, DATA));
      if (copied.digest !== before.digest) throw new TryStateError("SOURCE_CHANGED", "save dir changed during snapshot");
      manifest = {
        version: TRY_STATE_VERSION, kind: "snapshot", id, label: label ?? null,
        source: realish(saveDir), createdAt: new Date().toISOString(),
        files: before.files, skipped: before.skipped, digest: before.digest,
      };
      guard.write(join(staging, MANIFEST), JSON.stringify(manifest, null, 2));
    },
  }));
  if (!verifyUnchanged(saveDir, before.digest)) throw new TryStateError("ORIGINAL_CHANGED", "original save dir changed during snapshot");
  return { id, dir, manifest };
}

function readManifest(dir) {
  const p = join(dir, MANIFEST);
  if (!existsSync(p)) throw new TryStateError("NO_MANIFEST", `no committed manifest in ${dir}`);
  return JSON.parse(readFileSync(p, "utf8"));
}

/** Committed snapshots only (staging `.partial-*` dirs from a crash are ignored). */
export function listSnapshots(snapshotRoot) {
  if (!existsSync(snapshotRoot)) return [];
  const out = [];
  for (const n of readdirSync(snapshotRoot).sort()) {
    if (n.startsWith(PARTIAL)) continue;
    const d = join(snapshotRoot, n);
    if (!existsSync(join(d, MANIFEST))) continue;
    const m = readManifest(d);
    if (m.kind === "snapshot") out.push({ id: m.id, dir: d, manifest: m });
  }
  return out;
}

/** Verify a snapshot's data against its manifest (detects tampering/corruption). */
export function verifySnapshot(snapshotDir) {
  const m = readManifest(snapshotDir);
  return hashStateDir(join(snapshotDir, DATA)).digest === m.digest;
}

/**
 * Fork a snapshot into `tryRoot/<id>-fork/data` for a Try to run against. `saveDir` is the protected original.
 * @returns {{ forkDir: string, stateDir: string, manifest: object }}
 */
export function forkState({ snapshotDir, tryRoot, saveDir, onFile }) {
  assertOutsideSaveDir(saveDir, tryRoot);
  const guard = makeGuard(saveDir);
  const snap = readManifest(snapshotDir);
  if (!verifySnapshot(snapshotDir)) throw new TryStateError("SNAPSHOT_CORRUPT", `snapshot ${snap.id} does not match its manifest`);
  guard.mkdir(tryRoot);
  const forkDir = join(tryRoot, `${snap.id}-fork`);
  let manifest;
  withCleanup(guard, tryRoot, () => stagedCopy({
    guard, srcDir: join(snapshotDir, DATA), entries: snap.files, parent: tryRoot, finalDir: forkDir, onFile,
    extra: (staging) => {
      manifest = { version: TRY_STATE_VERSION, kind: "fork", id: `${snap.id}-fork`, snapshotId: snap.id, source: snap.source, createdAt: new Date().toISOString(), baseDigest: snap.digest };
      guard.write(join(staging, MANIFEST), JSON.stringify(manifest, null, 2));
    },
  }));
  return { forkDir, stateDir: join(forkDir, DATA), manifest };
}

/**
 * Restore a Try's progress as a parallel save beside the original (never into it).
 * `migrate(path, bytes)` -> { status: 'same'|'migrated'|'partial'|'incompatible'|'dropped', data?, note? }.
 * 'partial'/'incompatible' keep bytes (migrated or as-is) but make the result "not equivalent".
 * @returns {{ parallelSaveDir: string, status: 'equivalent'|'not equivalent', equivalent: boolean, reasons: object[], files: object[], originalDigest: string, originalUnchanged: true }}
 */
export function restoreState({ saveDir, forkDir, targetRoot, label, migrate, onFile }) {
  const root = targetRoot ?? dirname(resolve(saveDir));
  const forkData = existsSync(join(forkDir, DATA)) ? join(forkDir, DATA) : forkDir;
  assertOutsideSaveDir(saveDir, forkData);
  const guard = makeGuard(saveDir);
  const before = hashStateDir(saveDir);
  const fork = hashStateDir(forkData);
  guard.mkdir(root);
  const stem = `${basename(resolve(saveDir))}.try-${String(label || "restore").replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 40)}`;
  let n = 1;
  while (existsSync(join(root, `${stem}-${n}`))) n++;
  const finalDir = join(root, `${stem}-${n}`);
  assertOutsideSaveDir(saveDir, finalDir);
  const transform = (p, buf) => {
    if (!migrate) return { status: "same", data: buf };
    const r = migrate(p, buf) ?? { status: "same" };
    const status = r.status ?? "same";
    const data = status === "dropped" ? undefined : (r.data ?? buf);
    return { status, data, note: r.note };
  };
  let files = [];
  withCleanup(guard, root, () => {
    files = stagedCopy({
      guard, srcDir: forkData, entries: fork.files, parent: root, finalDir, transform, onFile, dataSub: "",
    });
  });

  const reasons = [];
  for (const f of files) {
    if (f.status === "partial" || f.status === "incompatible" || f.status === "dropped") reasons.push({ path: f.path, status: f.status, note: f.note ?? null });
  }
  for (const s of fork.skipped) reasons.push({ path: s.path, status: "skipped", note: s.reason });
  const equivalent = reasons.length === 0;
  const after = hashStateDir(saveDir);
  if (after.digest !== before.digest) throw new TryStateError("ORIGINAL_CHANGED", "original save dir changed during restore");
  const report = {
    version: TRY_STATE_VERSION, kind: "restore", parallelSaveDir: finalDir,
    status: equivalent ? "equivalent" : "not equivalent", equivalent, reasons,
    files: files.map(({ path, status, note }) => ({ path, status, note: note ?? null })),
    originalDigest: before.digest, originalUnchanged: true, createdAt: new Date().toISOString(),
  };
  guard.write(`${finalDir}.try-state.json`, JSON.stringify(report, null, 2));
  return report;
}
