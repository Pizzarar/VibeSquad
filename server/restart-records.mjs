// idea-3893: the restart-coord.mjs helpers `vs` startup paths (lead-handoff.mjs, watch-sets.mjs) need, in a leaf
// module with no project imports, so a broken restart-coord.mjs cannot crash `vs` before `vs restart` reports coord-load-failed,
// with plain static ESM imports (no require(esm), which needs Node >= 22.12; no top-level await, which broke `vite build`).
// restart-coord.mjs re-exports all of these.
import fs from "node:fs";
import path from "node:path";

/**
 * idea-475: why a held agent's owner record no longer counts as live: "archived" (archivedAt), "exited" (an exit, or a
 * closed/lost record that cannot resume), else null. A missing record is not "gone" here (the list may be partial):
 * holderLeads reports it as having no owner record, and it keeps blocking.
 */
export function ownerGone(a) {
  if (!a || typeof a !== "object") return null;
  if (a.archivedAt || a.archived) return "archived";
  if (a.exit || a.status === "exited" || ((a.status === "closed" || a.status === "lost") && a.resumable !== true)) return "exited";
  return null;
}

const IN_FLIGHT = new Set(["running", "queued", "initializing", "starting", "working"]);

// A stale worker can still own a real shell that blocks restart. Keep this
// narrower handoff rule separate from ownerGone and the drain accounting.
export function isInFlightHandoffWorker(a) {
  if (!a?.id || ownerGone(a) || a.lost || a.held || a.parked || a.labels?.["vs.scheduler-release"]) return false;
  return IN_FLIGHT.has(String(a.status ?? "").toLowerCase());
}

/** Calm Restarts S2 (RC2): single `restart-*.json` reader, path-containment + regular-file validation. */
export const RESTART_RECORD_RE = /^restart-[^/\\]+\.json$/;

/**
 * Validate that `fileOrName` is a regular, non-symlink `restart-*.json` file directly contained in `homeDir`.
 * Returns `{ file, name, stat }` or `null` on traversal, symlink, directory/non-regular file, or missing file.
 */
export function resolveContainedRestartFile(homeDir, fileOrName) {
  if (typeof homeDir !== "string" || !homeDir || typeof fileOrName !== "string" || !fileOrName) return null;
  const resolvedHome = path.resolve(homeDir);
  const candidate = path.isAbsolute(fileOrName) ? path.resolve(fileOrName) : path.resolve(resolvedHome, fileOrName);
  const name = path.basename(candidate);
  if (path.dirname(candidate) !== resolvedHome || !RESTART_RECORD_RE.test(name)) return null;
  let stat;
  try {
    stat = fs.lstatSync(candidate);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null; // rejects symlinks, directories, FIFOs, sockets, devices
  try {
    const realHome = fs.realpathSync(resolvedHome);
    const realTarget = fs.realpathSync(candidate);
    if (path.dirname(realTarget) !== realHome || path.basename(realTarget) !== name) return null;
  } catch {
    return null;
  }
  return { file: candidate, name, stat };
}

/**
 * Read and parse a single contained `restart-*.json` record in `homeDir`.
 * Returns `{ file, name, mtimeMs, rec }` or `null` if invalid, uncontained, non-regular, or unreadable.
 */
export function readRestartRecord(homeDir, fileOrName, { cache = null } = {}) {
  const checked = resolveContainedRestartFile(homeDir, fileOrName);
  if (!checked) return null;
  const { file, name, stat } = checked;
  if (cache instanceof Map) {
    const hit = cache.get(name);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
      return { file, name, mtimeMs: stat.mtimeMs, rec: hit.rec };
    }
  }
  let rec;
  try {
    rec = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return null;
  if (cache instanceof Map) cache.set(name, { mtimeMs: stat.mtimeMs, size: stat.size, rec });
  return { file, name, mtimeMs: stat.mtimeMs, rec };
}

/**
 * List validated `restart-*.json` records in `homeDir`, newest filename first.
 * Optional `max` caps returned records; optional `cache` (Map) caches parsed records by mtime+size.
 */
export function listRestartRecords(homeDir, { max = Infinity, cache = null } = {}) {
  if (typeof homeDir !== "string" || !homeDir) return [];
  let names;
  try { names = fs.readdirSync(homeDir); } catch { return []; }
  const sorted = names.filter((n) => RESTART_RECORD_RE.test(n)).sort().reverse();
  const out = [];
  for (const name of sorted) {
    if (out.length >= max) break;
    const item = readRestartRecord(homeDir, name, { cache });
    if (item) out.push(item);
  }
  return out;
}

export function matchesWorkScope(work, team, lane) {
  return typeof work.project === "string" && work.project.toLowerCase() === String(team || "vibesquad").toLowerCase() &&
    (!lane || (typeof work.lane === "string" && work.lane.toLowerCase() === String(lane).toLowerCase()));
}
