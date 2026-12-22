// Leaf reader for branch-preview state (running record + persistent pin). Imports nothing that reaches managed-scratch,
// cli/remote or branch-preview, so restart-coord / commitments stay inside the sync-runtime closure.
// branch-preview.mjs re-exports readPreview and builds its state paths from these helpers.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkRef } from "./preview-safe.mjs";
import { vibesquadHome } from "./teams-file.mjs";

const SHA_RE = /^[0-9a-f]{7,40}$/i;
// Same contract as cli/remote.mjs scratchNameOf (kept in step by test/preview-read.test.mjs).
const SCRATCH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export function safeNameOf(value, kind = "unit") {
  const raw = String(value ?? "").trim();
  if (!raw || raw.includes("..")) throw new Error(`refused scratch ${kind} "${raw}": empty or contains ".."`);
  const s = raw.replace(/[\\/]+$/, "").replace(/\.git$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "");
  if (!SCRATCH_NAME_RE.test(s)) throw new Error(`refused scratch ${kind} "${raw}": not a safe directory name`);
  return s;
}

export function shasMatch(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (!SHA_RE.test(x) || !SHA_RE.test(y)) return false;
  if (x === y) return true;
  return Math.min(x.length, y.length) >= 7 && (x.startsWith(y) || y.startsWith(x));
}

/** Collision-free key: url-safe encoding of the ref + a short hash of the EXACT ref (feat/x and feat-x differ). */
export const previewSlug = (ref) => safeNameOf(`preview-${checkRef(ref).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60)}-${createHash("sha256").update(ref).digest("hex").slice(0, 10)}`, "unit");
export const stateDir = (project, home) => join(home ?? vibesquadHome(), "branch-previews", safeNameOf(project, "project"));
export const stateFile = (project, ref, home) => join(stateDir(project, home), previewSlug(ref) + ".json");
export const pinFile = (project, ref, home) => stateFile(project, ref, home).replace(/\.json$/, ".pin.json");
export const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };

/** Running record merged with the persistent pin; a stopped preview still reports its pin (pid null). */
export function readPreview(project, ref, { home, forCommitmentSha } = {}) {
  const rec = readJson(stateFile(project, ref, home)), pin = readJson(pinFile(project, ref, home));
  if (!rec && !pin) return null;
  const base = rec ?? { project, ref, branch: ref, pid: null, repoRoot: pin.repoRoot };
  // A refreshing pin is provisional until the final state commit. Only commitment reconciliation
  // validates an old-SHA record against the previous committed stamp; hit promotion still uses the new one.
  const pinnedSha = pin?.provisionalFromSha && shasMatch(forCommitmentSha, pin.provisionalFromSha)
    ? pin.provisionalFromSha
    : pin?.pinnedSha;
  const merged = pin ? { ...base, pinnedSha, pinnedAt: pin.pinnedAt, versionId: base.versionId ?? pin.versionId } : base;
  return { ...merged, pinnedSha: merged.pinnedSha ?? merged.sha };
}
