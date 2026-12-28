// Loud, race-proof frontend build (Solid952 M2). Vite builds into a build-specific stage dir
// (`.vs-dist-stage-<pid>-<rand>`), never straight into `dist/`; only a stage dir whose own index.html exists and is
// non-empty is swapped in as `dist/`. A concurrent writer creating `dist/index.html` mid-build therefore cannot mask a
// no-op build (vite exits 0, writes nothing: Solid916), and a failed build leaves the old `dist/` untouched.
// `npm run build` runs this file; viteBuild (server/sync-runtime.mjs) and ensureDist (scripts/ui-overlap/env.mjs)
// use the same three helpers around their own vite spawn.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

export const EMPTY_BUILD_ERROR = "vite build exited 0 but wrote no dist/index.html";
const EMPTY_HINT = "check vite.config.ts and the server modules it imports for a top-level await";

/** Create a fresh, empty, build-specific stage dir beside `dist/` (inside the repo root, so vite accepts it as outDir). */
export function makeStageDir(repoRoot) {
  const stage = join(repoRoot, `.vs-dist-stage-${process.pid}-${randomBytes(4).toString("hex")}`);
  mkdirSync(stage, { recursive: true });
  return stage;
}

/** Remove a stage dir (best effort; call in `finally`). */
export function discardStage(stage) {
  try { rmSync(stage, { recursive: true, force: true }); } catch {}
}

/**
 * Verify the stage holds this build's non-empty index.html, then replace `dist/` with it. Throws EMPTY_BUILD_ERROR when
 * it does not (the old `dist/` stays as it was). The caller still calls discardStage in `finally`.
 */
export function promoteStage(repoRoot, stage) {
  const stageIndex = join(stage, "index.html");
  let size = 0;
  try { size = statSync(stageIndex).size; } catch {}
  if (size <= 0) throw new Error(`${EMPTY_BUILD_ERROR} (${stageIndex} is ${existsSync(stageIndex) ? "empty" : "missing"}); ${EMPTY_HINT}`);
  const dist = join(repoRoot, "dist");
  const old = join(repoRoot, `.vs-dist-old-${process.pid}-${randomBytes(4).toString("hex")}`);
  const hadDist = existsSync(dist);
  if (hadDist) renameSync(dist, old);
  try {
    renameSync(stage, dist);
  } catch (err) {
    if (hadDist) {
      let restoreErr = null;
      try { renameSync(old, dist); } catch (e) { restoreErr = e; }
      if (restoreErr) {
        throw new Error(`promoting ${stage} to ${dist} failed (${err?.message ?? err}) and restoring the previous build failed too (${restoreErr?.message ?? restoreErr}); the last good build is stranded at ${old}, move it back to ${dist}`, { cause: err });
      }
    }
    throw err;
  }
  if (hadDist) discardStage(old);
}

/** Synchronous vite build + verify + promote. `exec` is injectable for tests; it receives vite's CLI args. */
export function buildDistSync(repoRoot, { exec = execFileSync, stdio = ["ignore", "pipe", "pipe"], extra = {} } = {}) {
  const vite = join(repoRoot, "node_modules", "vite", "bin", "vite.js");
  const stage = makeStageDir(repoRoot);
  try {
    exec(process.execPath, [vite, "build", "--outDir", stage], { cwd: repoRoot, encoding: "utf8", windowsHide: true, stdio, ...extra });
    promoteStage(repoRoot, stage);
  } finally {
    discardStage(stage);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try {
    // npm runs scripts from the package root, so cwd is the repo being built.
    buildDistSync(process.cwd(), { stdio: "inherit" });
  } catch (err) {
    console.error(`[build-dist] ${err?.message ?? err}`);
    process.exitCode = 1;
  }
}
