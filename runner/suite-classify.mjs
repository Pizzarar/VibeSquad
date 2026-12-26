// Pure test-run classifier shared by scripts/suite-lock.mjs and runner/drain-hook.mjs.
// Lives under runner/ so runtime code and minimal ["server", "runner"] test fixtures carry it without pulling in scripts/.
import { statSync } from "node:fs";
import path from "node:path";

export const SMALL_MAX_FILES = 4;

const GLOB_CHAR_RE = /[*?[\]{}]/;
const EXPLICIT_TEST_FILE_RE = /\.(?:test|spec|fixture)\.(?:m?js|cjs|mts|cts|ts)$/i;

/**
 * idea-3534: classify a `run-tests.mjs` invocation. Only 1..maxFiles explicit test files (no flags, no globs, no
 * directories) qualify for the small lane; everything else (empty default, >maxFiles, globs, dirs, flags) uses the
 * single machine-wide full suite slot.
 */
export function classifyTestRun(files = [], { root = process.cwd(), maxFiles = SMALL_MAX_FILES, stat = statSync } = {}) {
  if (!Array.isArray(files) || files.length === 0) return { full: true, small: false, reason: "no file args (full suite)" };
  if (files.length > maxFiles) return { full: false, small: false, reason: `${files.length} file args exceeds small-lane limit of ${maxFiles}` };
  for (const arg of files) {
    if (typeof arg !== "string" || !arg.trim()) return { full: false, small: false, reason: "empty file arg" };
    if (arg.startsWith("-")) return { full: false, small: false, reason: `flag arg ${arg} cannot use the small lane` };
    if (GLOB_CHAR_RE.test(arg)) return { full: false, small: false, reason: `glob pattern ${arg} cannot use the small lane` };
    if (!EXPLICIT_TEST_FILE_RE.test(arg)) return { full: false, small: false, reason: `${arg} is not an explicit test file` };
    const resolved = path.isAbsolute(arg) ? arg : path.resolve(root, arg);
    try {
      if (stat(resolved).isDirectory()) return { full: false, small: false, reason: `directory ${arg} cannot use the small lane` };
    } catch (e) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") return { full: false, small: false, reason: `cannot inspect ${arg} (${e?.code || e?.message})` };
    }
  }
  return { full: false, small: true, reason: null };
}
