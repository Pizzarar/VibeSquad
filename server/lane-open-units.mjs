// Shared TASKS.json open-unit rule (idle-lane-kick + studio-scheduler laneNext). Pure; no server imports.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { sep } from "node:path";

// Allowlist: a unit is open work only in a live state. done/superseded/dropped/blocked/deferred/anything unknown is not.
export const OPEN_UNIT = new Set(["todo", "running", "ready", "open", "pending", "queued", "in-progress", "in_progress", "inprogress"]);
// What the desk Timeline shows as next: only the live states, so legacy queued/pending units never take a slot.
export const NEXT_UNIT = new Set(["todo", "running", "ready"]);
export const GOAL_MAX = 100;
export const TASKS_MAX_BYTES = 2 * 1024 * 1024;

export const isOpenUnit = (u) => OPEN_UNIT.has(String(u?.status ?? "todo").toLowerCase());

/** Open units of a parsed TASKS.json doc, in file order. */
export const openUnitsOf = (doc) => (Array.isArray(doc?.units) ? doc.units : []).filter(u => u && typeof u === "object" && isOpenUnit(u));

/** Next-up units of a parsed TASKS.json doc (todo/running/ready), in file order. */
export const nextUnitsOf = (doc) => openUnitsOf(doc).filter(u => NEXT_UNIT.has(String(u.status ?? "todo").toLowerCase()));

const featureOf = (u) => (typeof u?.feature === "string" ? u.feature.trim() : "");
const statusOf = (u) => String(u?.status ?? "todo").trim().toLowerCase();
/**
 * What the Timeline gets from one lane's units. `next`: the first `nextCap` next-up units, with or without a feature.
 * `rest`: every other unit that names a feature, so a feature's bar counts all of its pieces: next-up ones past the cap first, then blocked,
 * then the newest finished, `featureCap` at most. Dropped or superseded units are no piece.
 */
export function timelineUnitsOf(units, nextCap, featureCap) {
  const open = nextUnitsOf({ units }), next = open.slice(0, nextCap);
  const named = (status) => units.filter(u => u && typeof u === "object" && featureOf(u) && statusOf(u) === status);
  const unfinished = [...open.slice(nextCap).filter(featureOf), ...named("blocked")].slice(0, featureCap);
  const room = featureCap - unfinished.length;
  return { next, rest: [...unfinished, ...(room > 0 ? named("done").slice(-room) : [])] };
}

/**
 * Sync read of open units from `tasksPath`, which must be a regular file inside `boundary` (the selected checkout).
 * Missing/unreadable/malformed/non-regular/escaping -> []. Never throws, never blocks (a FIFO is opened O_NONBLOCK and refused).
 * The check is tied to the opened descriptor: open once, fstat it, resolve the real path, require it inside the
 * boundary's real path with the same dev+ino as the descriptor, then read from that descriptor.
 */
export function readOpenUnitsSync(tasksPath, boundary, pick = openUnitsOf) {
  let fd = null;
  try {
    if (!boundary) return [];
    if (lstatSync(tasksPath).isSymbolicLink()) return []; // portable symlink refusal (O_NOFOLLOW is absent on Windows)
    fd = openSync(tasksPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.size > BigInt(TASKS_MAX_BYTES)) return [];
    const real = realpathSync(tasksPath);
    const root = realpathSync(boundary);
    if (!real.startsWith(root.endsWith(sep) ? root : root + sep)) return [];
    const at = statSync(real, { bigint: true });
    if (at.dev !== opened.dev || at.ino !== opened.ino) return [];
    return pick(JSON.parse(readFileSync(fd, "utf8").replace(/^﻿/, "")));
  } catch {
    return [];
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* ignore */ }
  }
}
