// Default suite globs for `npm test` (scripts/run-tests.mjs) and the repo glob guard (test/suite-glob-guard.test.mjs).
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_SUITE_GLOBS = Object.freeze([
  "test/*.test.mjs",
  "server/hooks/*.test.ts",
]);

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
