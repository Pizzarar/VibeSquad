// Server-backed wireframe grid store (@Dra wireframe-store): pure, atomic writes, size cap,
// strict project/screen id validation, optimistic concurrency (version/etag), managed scratch root (R19).
import { createHash, randomBytes } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { withFileLock, withFileLockSync } from "./file-lock.mjs";
import { isValidProjectSlug } from "./playable-store.mjs";
import { resolveManagedScratchRoot } from "./scratch-paths.mjs";
import { GRID_SIZES, validateWireframeGrid } from "./wireframe-grid.ts";

export const MAX_WIREFRAME_BYTES = 256 * 1024;
export const MAX_WIREFRAME_RECORD_BYTES = MAX_WIREFRAME_BYTES + 4096;
export const MAX_WIREFRAME_LIST = 200;
export const WIREFRAME_RECORD_VERSION = 1;
export const WIREFRAME_STORE_DIR = ".wireframes";
export const STALE_TMP_MS = 5 * 60 * 1000;
const VERSION_ID_MAX = Number.MAX_SAFE_INTEGER - 1000;
const SCREEN_ID_RE = /^[a-z][a-z0-9-]{0,63}$/;
const STALE_TMP_RE = /^\.([a-z][a-z0-9-]{0,63})(?:\.json)?\.[a-f0-9]{12}\.tmp$/;

const TOP_KEYS = new Set(["name", "cols", "rows", "boxes", "versions", "riffs", "pinned", "ver"]);
const VERSION_KEYS = new Set(["v", "label", "boxes", "name", "cols", "rows", "riffs"]);
const RIFF_KEYS = new Set(["id", "model", "name", "note", "boxes"]);
const BOX_KEYS = new Set(["id", "title", "kind", "x", "y", "w", "h", "intent", "steer", "screenId"]);

export class WireframeStoreError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.name = "WireframeStoreError";
    Object.assign(this, extra);
  }
}
const fail = (code, msg, extra) => { throw new WireframeStoreError(code, msg, extra); };

export const isValidScreenId = (id) => typeof id === "string" && SCREEN_ID_RE.test(id);
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const knownSize = (c, r) => GRID_SIZES.some(([gc, gr]) => gc === c && gr === r);

// Reserved namespace outside managed scratch unit lifecycle (M4):
// <scratch>/.wireframes/<project>/<screenId>.json
// Leading dot ensures assertManagedScratchPath / sweepLocalScratch can never treat this as a <project>/<unit> dir.
function scratchRoot(options) {
  if (options?.scratchDir) return path.resolve(options.scratchDir);
  const home = options?.homeDir || options?.baseDir;
  if (home) return path.resolve(home, "scratch");
  if (process.env.VIBESQUAD_SCRATCH_DIR) return resolveManagedScratchRoot();
  if (process.env.VIBESQUAD_HOME) return path.resolve(process.env.VIBESQUAD_HOME, "scratch");
  return resolveManagedScratchRoot();
}

function projectBase(project, options) {
  if (!isValidProjectSlug(project)) fail("INVALID_PROJECT", "Invalid project slug");
  const root = scratchRoot(options);
  const nsDir = path.join(root, WIREFRAME_STORE_DIR);
  const base = path.resolve(nsDir, project);
  if (path.dirname(base) !== nsDir) fail("INVALID_PROJECT", "Project path escapes store root");
  return { root, nsDir, base };
}

function screenPaths(project, screenId, options) {
  if (!isValidScreenId(screenId)) fail("INVALID_SCREEN_ID", "Invalid wireframe screen id");
  const { root, nsDir, base } = projectBase(project, options);
  const file = path.resolve(base, `${screenId}.json`);
  if (path.dirname(file) !== base) fail("INVALID_SCREEN_ID", "Screen path escapes store root");
  return { root, nsDir, base, file };
}

function refuseSymlinks(entries) {
  for (const entry of entries) {
    if (lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) {
      fail("INVALID_STORE_PATH", "Unexpected symlink in wireframe store");
    }
  }
}

function staleTmpAgeMs(options) {
  return Number.isFinite(options?.staleTmpMs) && options.staleTmpMs >= 0
    ? options.staleTmpMs
    : STALE_TMP_MS;
}

/** Remove stale `.<screenId>.<hex>.tmp` files older than `staleTmpMs` for one screen (caller holds the file lock). */
function cleanStaleScreenTempsLocked(base, screenId, options) {
  const cutoff = staleTmpAgeMs(options);
  const now = Date.now();
  let entries;
  try { entries = readdirSync(base, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const m = STALE_TMP_RE.exec(e.name);
    if (!m || m[1] !== screenId) continue;
    const p = path.join(base, e.name);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    if (now - st.mtimeMs >= cutoff) {
      try { rmSync(p, { force: true }); } catch { /* best-effort */ }
    }
  }
}

/** Sweep stale temp files during listWireframes, acquiring each screen's file lock non-blockingly (`timeoutMs: 0`). */
function cleanStaleProjectTemps(base, entries, options) {
  const cutoff = staleTmpAgeMs(options);
  const now = Date.now();
  const byScreen = new Map();
  for (const e of entries) {
    const m = STALE_TMP_RE.exec(e.name);
    if (!m) continue;
    const p = path.join(base, e.name);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    if (now - st.mtimeMs < cutoff) continue;
    const sid = m[1];
    if (!byScreen.has(sid)) byScreen.set(sid, []);
    byScreen.get(sid).push(p);
  }
  for (const [sid, files] of byScreen) {
    const target = path.join(base, `${sid}.json`);
    const lockPath = `${target}.lock`;
    if (lstatSync(lockPath, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    try {
      withFileLockSync(target, () => {
        const tNow = Date.now();
        for (const p of files) {
          const st = lstatSync(p, { throwIfNoEntry: false });
          if (!st || st.isSymbolicLink() || !st.isFile()) continue;
          if (tNow - st.mtimeMs >= cutoff) {
            try { rmSync(p, { force: true }); } catch { /* best-effort */ }
          }
        }
      }, { ...options?.lockOpts, timeoutMs: 0 });
    } catch {
      // Active writer holds the lock or fs error: leave cleanup for the writer or a later scan.
    }
  }
}

/**
 * Safely migrate any pre-M4 wireframe records from `<scratch>/<project>/wireframes` into
 * `<scratch>/.wireframes/<project>`. Skips if the new dir already exists, if the legacy path is a symlink,
 * or if a managed scratch unit named `wireframes` is registered for this project.
 * Each destination file is migrated under its file lock with non-clobbering linkSync so a concurrent PUT is never overwritten.
 */
function migrateLegacyDir(root, project, nsDir, base, options) {
  if (lstatSync(base, { throwIfNoEntry: false })) return;
  const legacyProj = path.resolve(root, project);
  const legacy = path.join(legacyProj, "wireframes");
  const legacyProjStat = lstatSync(legacyProj, { throwIfNoEntry: false });
  const legacyStat = lstatSync(legacy, { throwIfNoEntry: false });
  if (!legacyProjStat || legacyProjStat.isSymbolicLink() || !legacyProjStat.isDirectory()) return;
  if (!legacyStat || legacyStat.isSymbolicLink() || !legacyStat.isDirectory()) return;
  const regMarker = path.join(root, ".registry", "local", project, "wireframes.json");
  if (lstatSync(regMarker, { throwIfNoEntry: false })) return;

  let entries;
  try { entries = readdirSync(legacy, { withFileTypes: true }); } catch { return; }
  const toCopy = [];
  for (const e of entries) {
    if (!e.name.endsWith(".json") || e.name.startsWith(".") || !e.isFile()) continue;
    const screenId = e.name.slice(0, -5);
    if (!isValidScreenId(screenId)) continue;
    const src = path.join(legacy, e.name);
    try {
      const rec = readRecord(src, screenId);
      if (rec) toCopy.push({ screenId, name: e.name, raw: readFileSync(src, "utf8") });
    } catch { /* skip unreadable or malformed legacy files */ }
    if (toCopy.length >= MAX_WIREFRAME_LIST) break;
  }
  if (!toCopy.length) return;
  refuseSymlinks([nsDir]);
  mkdirSync(base, { recursive: true });
  refuseSymlinks([nsDir, base]);
  for (const item of toCopy) {
    const dest = path.join(base, item.name);
    if (lstatSync(dest, { throwIfNoEntry: false })) continue;
    refuseSymlinks([nsDir, base, dest, `${dest}.lock`]);
    try {
      withFileLockSync(dest, (lock) => {
        refuseSymlinks([nsDir, base, dest]);
        if (lstatSync(dest, { throwIfNoEntry: false })) return;
        const tmp = path.join(base, `.${item.screenId}.${randomBytes(6).toString("hex")}.tmp`);
        try {
          writeFileSync(tmp, item.raw, { encoding: "utf8", flag: "wx" });
          lock.assertOwned();
          try {
            linkSync(tmp, dest);
          } catch (linkErr) {
            if (linkErr?.code === "EEXIST") return;
            if (linkErr?.code === "ENOSYS" || linkErr?.code === "EXDEV" || linkErr?.code === "EPERM") {
              if (lstatSync(dest, { throwIfNoEntry: false })) return;
              lock.assertOwned();
              renameSync(tmp, dest);
              return;
            }
            throw linkErr;
          }
        } finally {
          rmSync(tmp, { force: true });
        }
      }, options?.lockOpts);
    } catch (err) {
      if (err instanceof WireframeStoreError) throw err;
    }
  }
}

function cleanBoxes(v, cols, rows, at, errors) {
  if (!Array.isArray(v)) { errors.push(`${at}: must be an array`); return null; }
  const ids = new Set();
  const out = [];
  for (let i = 0; i < v.length; i++) {
    const b = v[i];
    if (!isObj(b)) { errors.push(`${at}[${i}]: must be an object`); return null; }
    for (const k of Object.keys(b)) {
      if (!BOX_KEYS.has(k)) { errors.push(`${at}[${i}]: unknown field "${k}"`); return null; }
    }
    if (typeof b.id !== "string" || !b.id || b.id.length > 64 || b.id.includes("\0")) {
      errors.push(`${at}[${i}].id: must be a non-empty string`);
      return null;
    }
    if (ids.has(b.id)) { errors.push(`${at}[${i}].id: duplicate box id "${b.id}"`); return null; }
    ids.add(b.id);
    out.push({
      id: b.id, title: b.title, kind: b.kind, x: b.x, y: b.y, w: b.w, h: b.h,
      intent: b.intent, steer: Array.isArray(b.steer) ? [...b.steer] : b.steer,
      ...(b.screenId === undefined ? null : { screenId: b.screenId }),
    });
  }
  if (out.length) {
    const gridCheck = validateWireframeGrid({
      screen: "x",
      grid: [cols, rows],
      boxes: out.map(({ id: _id, ...rest }) => rest),
    });
    if (!gridCheck.ok) {
      errors.push(...gridCheck.errors.map((e) => `${at}: ${e}`));
      return null;
    }
  }
  return out;
}

function cleanRiffs(v, cols, rows, at, errors) {
  if (!Array.isArray(v)) { errors.push(`${at}: must be an array`); return null; }
  const out = [];
  for (let i = 0; i < v.length; i++) {
    const r = v[i];
    if (!isObj(r)) { errors.push(`${at}[${i}]: must be an object`); return null; }
    for (const k of Object.keys(r)) {
      if (!RIFF_KEYS.has(k)) { errors.push(`${at}[${i}]: unknown field "${k}"`); return null; }
    }
    if (typeof r.id !== "string" || typeof r.model !== "string" || typeof r.name !== "string" || typeof r.note !== "string") {
      errors.push(`${at}[${i}]: id, model, name and note must be strings`);
      return null;
    }
    if (r.id.includes("\0") || r.model.includes("\0") || r.name.includes("\0") || r.note.includes("\0")) {
      errors.push(`${at}[${i}]: NUL byte not allowed`);
      return null;
    }
    const rb = cleanBoxes(r.boxes, cols, rows, `${at}[${i}].boxes`, errors);
    if (!rb) return null;
    out.push({ id: r.id, model: r.model, name: r.name, note: r.note, boxes: rb });
  }
  return out;
}

/** Validate and normalize ScreenData using validateWireframeGrid. Never throws. */
export function validateScreenData(input) {
  const errors = [];
  if (!isObj(input)) return { ok: false, errors: ["data must be an object"] };
  for (const k of Object.keys(input)) {
    if (!TOP_KEYS.has(k)) errors.push(`unknown field "${k}"`);
  }
  if (typeof input.name !== "string" || !input.name.trim() || input.name.length > 200 || input.name.includes("\0")) {
    errors.push("name: must be a non-empty string (<= 200 chars)");
  }
  if (!Number.isInteger(input.cols) || !Number.isInteger(input.rows) || !knownSize(input.cols, input.rows)) {
    errors.push("cols/rows: must be a known grid size (24x16 or 12x20)");
  }
  if (typeof input.pinned !== "boolean") errors.push("pinned: must be a boolean");
  if (input.ver !== null && !Number.isSafeInteger(input.ver)) errors.push("ver: must be null or a safe integer");
  if (errors.length) return { ok: false, errors };

  const cols = input.cols;
  const rows = input.rows;
  const boxes = cleanBoxes(input.boxes, cols, rows, "boxes", errors);
  if (!boxes) return { ok: false, errors };

  const riffs = cleanRiffs(input.riffs, cols, rows, "riffs", errors);
  if (!riffs) return { ok: false, errors };

  if (!Array.isArray(input.versions)) return { ok: false, errors: ["versions: must be an array"] };
  const versions = [];
  const seenV = new Set();
  for (let i = 0; i < input.versions.length; i++) {
    const h = input.versions[i];
    const at = `versions[${i}]`;
    if (!isObj(h)) return { ok: false, errors: [`${at}: must be an object`] };
    for (const k of Object.keys(h)) {
      if (!VERSION_KEYS.has(k)) return { ok: false, errors: [`${at}: unknown field "${k}"`] };
    }
    if (!Number.isSafeInteger(h.v) || h.v < 1 || h.v >= VERSION_ID_MAX || seenV.has(h.v)) {
      return { ok: false, errors: [`${at}.v: must be a unique positive safe integer`] };
    }
    if (typeof h.label !== "string" || h.label.length > 200 || h.label.includes("\0")) {
      return { ok: false, errors: [`${at}.label: must be a string (<= 200 chars)`] };
    }
    if (typeof h.name !== "string" || !h.name.trim() || h.name.length > 200 || h.name.includes("\0")) {
      return { ok: false, errors: [`${at}.name: must be a non-empty string`] };
    }
    if (!Number.isInteger(h.cols) || !Number.isInteger(h.rows) || !knownSize(h.cols, h.rows)) {
      return { ok: false, errors: [`${at}.cols/rows: must be a known grid size`] };
    }
    const hb = cleanBoxes(h.boxes, h.cols, h.rows, `${at}.boxes`, errors);
    if (!hb) return { ok: false, errors };
    let vrf;
    if (h.riffs !== undefined) {
      const r = cleanRiffs(h.riffs, h.cols, h.rows, `${at}.riffs`, errors);
      if (!r) return { ok: false, errors };
      vrf = r;
    }
    seenV.add(h.v);
    versions.push({
      v: h.v, label: h.label, boxes: hb, name: h.name, cols: h.cols, rows: h.rows,
      ...(vrf ? { riffs: vrf } : null),
    });
  }

  return {
    ok: true,
    errors: [],
    data: { name: input.name, cols, rows, boxes, versions, riffs, pinned: input.pinned, ver: input.ver },
  };
}

function makeEtag(version, data) {
  const hash = createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 12);
  return `w${version}-${hash}`;
}

function readRecord(file, expectedScreenId = null) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink()) fail("INVALID_STORE_PATH", "Unexpected symlink in wireframe store");
  if (!stat.isFile()) return null;
  if (stat.size > MAX_WIREFRAME_RECORD_BYTES) return null;
  const raw = readFileSync(file, "utf8");
  const parsed = JSON.parse(raw);
  if (
    !isObj(parsed)
    || parsed.v !== WIREFRAME_RECORD_VERSION
    || !Number.isInteger(parsed.version)
    || parsed.version < 1
    || typeof parsed.screenId !== "string"
    || !isValidScreenId(parsed.screenId)
    || (expectedScreenId !== null && parsed.screenId !== expectedScreenId)
    || !isObj(parsed.data)
  ) {
    return null;
  }
  const check = validateScreenData(parsed.data);
  if (!check.ok) return null;
  const etag = typeof parsed.etag === "string" && parsed.etag ? parsed.etag : makeEtag(parsed.version, check.data);
  return {
    screenId: parsed.screenId,
    version: parsed.version,
    etag,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    data: check.data,
  };
}

const chains = new Map();
function serialize(key, fn) {
  const prev = chains.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  chains.set(key, tail);
  tail.finally(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return next;
}
export const pendingWriteQueueSize = () => chains.size;

const normEtag = (v) => v.trim().replace(/^W\//, "").replace(/^"|"$/g, "");

/** List saved wireframe screens for a project, sorted by screenId (capped at MAX_WIREFRAME_LIST). */
export function listWireframes(project, options) {
  const { root, nsDir, base } = projectBase(project, options);
  refuseSymlinks([nsDir, base]);
  migrateLegacyDir(root, project, nsDir, base, options);
  let entries;
  try { entries = readdirSync(base, { withFileTypes: true }); } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
  cleanStaleProjectTemps(base, entries, options);
  const limit = Number.isInteger(options?.maxList) && options.maxList > 0
    ? Math.min(options.maxList, MAX_WIREFRAME_LIST)
    : MAX_WIREFRAME_LIST;
  const candidates = entries
    .filter((e) => e.name.endsWith(".json") && !e.name.startsWith(".") && isValidScreenId(e.name.slice(0, -5)))
    .sort((a, b) => a.name.localeCompare(b.name));
  const out = [];
  for (const e of candidates) {
    if (out.length >= limit) break;
    const file = path.join(base, e.name);
    if (e.isSymbolicLink()) fail("INVALID_STORE_PATH", "Unexpected symlink in wireframe store");
    if (!e.isFile()) continue;
    const screenId = e.name.slice(0, -5);
    refuseSymlinks([file]);
    try {
      const rec = readRecord(file, screenId);
      if (!rec) continue;
      out.push({
        screenId,
        name: rec.data.name,
        cols: rec.data.cols,
        rows: rec.data.rows,
        version: rec.version,
        etag: rec.etag,
        updatedAt: rec.updatedAt,
        pinned: Boolean(rec.data.pinned),
        boxCount: Array.isArray(rec.data.boxes) ? rec.data.boxes.length : 0,
      });
    } catch (err) {
      if (err instanceof WireframeStoreError) throw err;
      // Skip malformed files during listing so one bad file cannot break the project list.
    }
  }
  return out;
}

/** Read one wireframe screen. Returns null when not stored yet. */
export function getWireframe(project, screenId, options) {
  const { root, nsDir, base, file } = screenPaths(project, screenId, options);
  refuseSymlinks([nsDir, base, file]);
  migrateLegacyDir(root, project, nsDir, base, options);
  try {
    return readRecord(file, screenId);
  } catch (e) {
    if (e instanceof WireframeStoreError) throw e;
    return null;
  }
}

/**
 * Save a wireframe screen atomically with cross-process file lock and optimistic concurrency.
 * `expectedVersion` (integer >= 0, where 0 means "must not exist yet") and/or `expectedEtag`/`ifMatch` (string)
 * reject stale writes with WireframeStoreError("CONFLICT", ..., { current }).
 */
export async function putWireframe(
  project,
  screenId,
  data,
  { expectedVersion = undefined, expectedEtag = undefined, ifMatch = undefined } = {},
  options,
) {
  const { root, nsDir, base, file } = screenPaths(project, screenId, options);
  refuseSymlinks([nsDir, base, file, `${file}.lock`]);

  if (expectedVersion !== undefined) {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
      fail("INVALID_VERSION", "expectedVersion must be a non-negative integer");
    }
  }
  if (ifMatch !== undefined) {
    if (typeof ifMatch !== "string" || ifMatch.includes("\0")) {
      fail("INVALID_VERSION", "If-Match must be a string");
    }
  }
  if (expectedEtag !== undefined) {
    if (typeof expectedEtag !== "string" || expectedEtag.includes("\0")) {
      fail("INVALID_VERSION", "expectedEtag must be a string");
    }
  }
  if (ifMatch !== undefined && expectedEtag !== undefined) {
    if (normEtag(ifMatch) !== normEtag(expectedEtag)) {
      fail("INVALID_VERSION", "Contradictory If-Match and expectedEtag preconditions");
    }
  }
  const effectiveEtag = ifMatch !== undefined ? ifMatch : expectedEtag;
  if (expectedVersion === undefined && effectiveEtag === undefined) {
    fail("PRECONDITION_REQUIRED", "PUT requires expectedVersion, If-Match, or expectedEtag");
  }

  // Size cap first: never walk an oversized or cyclic object with the validator.
  let rawText;
  try { rawText = JSON.stringify(data); } catch {
    fail("INVALID_DATA", "Screen data must be JSON-serializable");
  }
  if (typeof rawText !== "string") fail("INVALID_DATA", "Screen data must be an object");
  if (rawText.includes("\0")) fail("INVALID_DATA", "Screen data must not contain NUL bytes");
  const rawBytes = Buffer.byteLength(rawText, "utf8");
  if (rawBytes > MAX_WIREFRAME_BYTES) {
    fail("SCREEN_TOO_LARGE", `Screen data is ${rawBytes} bytes; cap is ${MAX_WIREFRAME_BYTES}`);
  }

  const check = validateScreenData(data);
  if (!check.ok) fail("INVALID_DATA", `Invalid screen data: ${check.errors.slice(0, 5).join("; ")}`);

  return serialize(`${project}/${screenId}`, async () => {
    refuseSymlinks([nsDir, base, file, `${file}.lock`]);
    migrateLegacyDir(root, project, nsDir, base, options);
    mkdirSync(base, { recursive: true });
    refuseSymlinks([nsDir, base, file, `${file}.lock`]);

    return withFileLock(file, (lock) => {
      refuseSymlinks([nsDir, base, file]);
      cleanStaleScreenTempsLocked(base, screenId, options);
      let existing = null;
      try { existing = readRecord(file, screenId); } catch (e) {
        if (e instanceof WireframeStoreError) throw e;
        existing = null;
      }

      const currentVersion = existing ? existing.version : 0;
      const currentEtag = existing ? existing.etag : null;

      if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
        fail("CONFLICT", `Version conflict: expected ${expectedVersion}, current is ${currentVersion}`, { current: existing });
      }
      if (effectiveEtag !== undefined) {
        const normalized = normEtag(effectiveEtag);
        if (normalized === "") {
          if (existing !== null) fail("CONFLICT", "Screen already exists", { current: existing });
        } else if (!existing || currentEtag !== normalized) {
          fail("CONFLICT", "ETag conflict: screen was updated elsewhere", { current: existing });
        }
      }

      const version = currentVersion + 1;
      const etag = makeEtag(version, check.data);
      const updatedAt = new Date().toISOString();
      const record = {
        v: WIREFRAME_RECORD_VERSION,
        screenId,
        version,
        etag,
        updatedAt,
        data: check.data,
      };
      const text = JSON.stringify(record);
      if (Buffer.byteLength(text, "utf8") > MAX_WIREFRAME_RECORD_BYTES) {
        fail("SCREEN_TOO_LARGE", "Serialized wireframe record exceeds size cap");
      }

      const tmp = path.join(base, `.${screenId}.${randomBytes(6).toString("hex")}.tmp`);
      try {
        writeFileSync(tmp, text, { encoding: "utf8", flag: "wx" });
        lock.assertOwned();
        renameSync(tmp, file);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }

      return { screenId, version, etag, updatedAt, data: check.data };
    }, options?.lockOpts);
  });
}
