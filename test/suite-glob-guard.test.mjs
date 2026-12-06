import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import {
  DEFAULT_SUITE_GLOBS,
  findRepoTestFiles,
  resolveDefaultSuiteFiles,
  unmatchedSuiteTestFiles,
} from "../scripts/suite-globs.mjs";

const ROOT = resolve(import.meta.dirname, "..");

test("every *.test.(mjs|ts) file in the repo is matched by DEFAULT_SUITE_GLOBS", () => {
  const discovered = findRepoTestFiles(ROOT);
  const unmatched = unmatchedSuiteTestFiles(ROOT);
  assert.deepEqual(
    unmatched,
    [],
    `Unmatched test file(s) would be silently skipped by \`npm test\`.\n` +
      `Move them under an existing glob (${DEFAULT_SUITE_GLOBS.join(", ")}) or update DEFAULT_SUITE_GLOBS in scripts/suite-globs.mjs:\n` +
      unmatched.join("\n"),
  );
  const resolved = resolveDefaultSuiteFiles(ROOT);
  assert.deepEqual(resolved, discovered, "fs.globSync(DEFAULT_SUITE_GLOBS) matches the exact repo test file set");
  assert.ok(resolved.includes("server/hooks/agent-duties-e2e.test.ts"));
  assert.ok(resolved.includes("server/hooks/spawn-prompt-hygiene.test.ts"));
});

test("guard walker: flags stray *.test.(mjs|ts) files and skips node_modules, worktrees, fixtures, and temp dirs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vs-glob-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const touch = (rel) => {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, "// test\n", "utf8");
  };

  // Matched by DEFAULT_SUITE_GLOBS
  touch("test/alpha.test.mjs");
  touch("server/hooks/beta.test.ts");

  // Excluded trees (node_modules, worktrees, fixtures, run-tests temp)
  touch("node_modules/pkg/dep.test.ts");
  touch("server/node_modules/pkg/dep.test.mjs");
  touch(".worktrees/wt-1/test/x.test.mjs");
  touch("worktrees/wt-2/server/hooks/x.test.ts");
  touch(".claude/worktrees/wt-3/test/x.test.mjs");
  touch("test/fixtures/fx.test.mjs");
  touch("server/fixtures/fx.test.ts");
  touch(".tmp-hang-abc/hung.test.mjs");

  // Stray test files that must be flagged
  const offenders = [
    "cli/stray.test.mjs",
    "server/hooks/nested/deep.test.ts",
    "server/hooks/wrong-ext.test.mjs",
    "server/stray.test.ts",
    "test/helpers/nested.test.mjs",
    "test/wrong-ext.test.ts",
  ];
  for (const rel of offenders) touch(rel);

  assert.deepEqual(unmatchedSuiteTestFiles(dir), offenders);
  assert.deepEqual(resolveDefaultSuiteFiles(dir), ["server/hooks/beta.test.ts", "test/alpha.test.mjs"]);

  // Regression check for idea-1780: the pre-fix single glob misses server/hooks/*.test.ts.
  assert.deepEqual(unmatchedSuiteTestFiles(ROOT, ["test/*.test.mjs"]), [
    "server/hooks/agent-duties-e2e.test.ts",
    "server/hooks/spawn-prompt-hygiene.test.ts",
  ]);
});
