// F4 (PLAN_FEATURE_WAVES_1222): read-only area index over lane docs. One area per lane: its SPEC.md paths and open TASKS.json units.
// Strictly read-only: no writes, no registry loader (the caller passes an already-loaded teams snapshot), regular files only,
// everything contained in `baseDir` (the selected checkout). Reuses lane-open-units (the reader laneNext and idle-kick share).
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { GOAL_MAX, openUnitsOf, readOpenUnitsSync } from "./lane-open-units.mjs";

export const AREA_MAX = 200;
export const OPEN_UNITS_PER_AREA_MAX = 50;
const LANE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const rows = (x) => (Array.isArray(x) ? x : []);

/** Lane ids for `project`: the snapshot's lanes (non-array tolerated), plus real directories under docs/lanes. */
function laneIds(project, teamsConfig, lanesDir) {
  const ids = new Set();
  const want = String(project ?? "").toLowerCase();
  for (const t of rows(teamsConfig?.teams)) {
    if (!t || typeof t !== "object" || (want && String(t.id ?? "").toLowerCase() !== want)) continue;
    for (const l of rows(t.lanes)) {
      const id = typeof l === "string" ? l : l?.id;
      if (typeof id === "string" && LANE_ID_RE.test(id)) ids.add(id);
    }
  }
  try {
    for (const e of readdirSync(lanesDir, { withFileTypes: true })) if (e.isDirectory() && LANE_ID_RE.test(e.name)) ids.add(e.name);
  } catch { /* no docs/lanes */ }
  return [...ids].sort().slice(0, AREA_MAX);
}

/** `rel` of a regular, non-symlink file whose real path stays inside root; else null. */
function regularFileIn(root, abs) {
  try {
    const st = lstatSync(abs);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return realpathSync(abs).startsWith(root.endsWith(sep) ? root : root + sep) ? true : null;
  } catch {
    return null;
  }
}

/**
 * @param {{project?: string, baseDir?: string, rootDir?: string, teamsConfig?: object}} o
 * @returns {{area: string, specs: string[], openUnits: {id: string, goal: string, status: string}[]}[]}
 */
export function areaIndex({ project, baseDir, rootDir, teamsConfig } = {}) {
  try {
    const base = baseDir || rootDir;
    if (!base) return [];
    const root = realpathSync(base);
    const lanesDir = join(base, "docs", "lanes");
    const out = [];
    for (const area of laneIds(project, teamsConfig, lanesDir)) {
      try {
        const spec = join(lanesDir, area, "SPEC.md");
        const specs = regularFileIn(root, spec) ? [`docs/lanes/${area}/SPEC.md`] : [];
        const openUnits = readOpenUnitsSync(join(lanesDir, area, "TASKS.json"), base, openUnitsOf)
          .slice(0, OPEN_UNITS_PER_AREA_MAX)
          .map(u => ({ id: String(u.id ?? ""), goal: String(u.goal ?? "").slice(0, GOAL_MAX), status: String(u.status ?? "todo") }));
        if (specs.length || openUnits.length) out.push({ area, specs, openUnits });
      } catch { /* bad lane: skipped */ }
    }
    return out;
  } catch {
    return [];
  }
}
