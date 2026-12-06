// Default suite globs for `npm test` (scripts/run-tests.mjs) and the repo glob guard (test/suite-glob-guard.test.mjs).
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_SUITE_GLOBS = Object.freeze([
  "test/*.test.mjs",
  "server/hooks/*.test.ts",
]);

const TEST_FILE_RE = /\.test\.(?:mjs|ts)$/;

const IGNORED_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  "worktrees",
  ".worktrees",
  "fixtures",
  "__fixtures__",
  "dist",
  "dist-remote",
  "dist-desktop",
  ".vite",
  "scratch",
]);

const IGNORED_REL_DIRS = new Set([
  "src-tauri/target",
  "src-tauri/runtime",
]);

function shouldSkipDir(name, relPosix) {
  return (
    IGNORED_DIR_NAMES.has(name) ||
    IGNORED_REL_DIRS.has(relPosix) ||
    name.startsWith(".tmp-")
  );
}

/** True when `relPosixPath` (repo-relative, `/` separators) matches any glob in `globs`. */
export function matchesDefaultSuiteGlobs(relPosixPath, globs = DEFAULT_SUITE_GLOBS) {
  return globs.some((g) => path.posix.matchesGlob(relPosixPath, g));
}

/** Sorted repo-relative POSIX paths resolved by `globs` under `root`. */
export function resolveDefaultSuiteFiles(root, globs = DEFAULT_SUITE_GLOBS) {
  return [
    ...new Set(
      fs.globSync(globs, { cwd: root }).map((f) => f.split(path.sep).join("/")),
    ),
  ].sort();
}

/** Walk `root` for `*.test.(mjs|ts)` files outside node_modules, worktrees, fixtures, and build/temp dirs. */
export function findRepoTestFiles(root) {
  const found = [];
  function walk(dir, relPrefix) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!shouldSkipDir(entry.name, rel)) walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
        found.push(rel);
      }
    }
  }
  walk(root, "");
  return found.sort();
}

/** Repo `*.test.(mjs|ts)` files under `root` not matched by `globs`. */
export function unmatchedSuiteTestFiles(root, globs = DEFAULT_SUITE_GLOBS) {
  return findRepoTestFiles(root).filter((f) => !matchesDefaultSuiteGlobs(f, globs));
}
