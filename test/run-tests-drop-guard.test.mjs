// idea-3462: a test file that stops partway must fail the suite run loudly instead of reading nearly green.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dropGuardFindings } from "../scripts/test-drop-guard.mjs";
import { readLast, SMALL_MAX_FILES, suitePaths } from "../scripts/suite-lock.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const FX = "test/fixtures/drop-guard";

function runSuite(t, file) {
  const dir = mkdtempSync(path.join(tmpdir(), "vs-drop-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // > SMALL_MAX_FILES puts the run on the main suite slot so it writes vibesquad-npm-test-last.json.
  const extras = Array.from({ length: SMALL_MAX_FILES }, (_, i) => {
    const f = path.join(dir, `noop-${i}.test.mjs`);
    writeFileSync(f, 'import test from "node:test";\ntest("noop", () => {});\n');
    return f;
  });
  const env = { ...process.env, VIBESQUAD_TEST_LOCK_DIR: dir, VIBESQUAD_HOME: dir, VS_TEST_ORPHAN_GUARD: "0" };
  delete env.NODE_TEST_CONTEXT; // we run under node --test; the inner run must be a top-level one with its own reporters
  const r = spawnSync(process.execPath, ["scripts/run-tests.mjs", `${FX}/${file}`, ...extras], {
    cwd: root, encoding: "utf8", timeout: 90000,
    env,
  });
  return { r, last: readLast(suitePaths(dir)) };
}

test("exit(0) mid-file: node says green, the runner fails it and names the file and counts", (t) => {
  const { r, last } = runSuite(t, "exit-midfile.fixture.mjs");
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /DROPPED TESTS in test\/fixtures\/drop-guard\/exit-midfile\.fixture\.mjs: 4 queued but only 2 finished/);
  assert.deepEqual(last.failingFiles, [`${FX}/exit-midfile.fixture.mjs`]);
  assert.ok(last.fail >= 1);
  assert.deepEqual(last.droppedFiles, [{ file: `${FX}/exit-midfile.fixture.mjs`, enqueued: 4, ended: 2 }]);
});

test("late async error after the tests ended: failed, named as a late error", (t) => {
  const { r, last } = runSuite(t, "late-error.fixture.mjs");
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /LATE ASYNC ERROR in test\/fixtures\/drop-guard\/late-error\.fixture\.mjs/);
  assert.deepEqual(last.failingFiles, [`${FX}/late-error.fixture.mjs`]);
});

test("a clean file (nested test, suite, skip) is not flagged", (t) => {
  const { r, last } = runSuite(t, "clean.fixture.mjs");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /DROPPED|LATE ASYNC/);
  assert.deepEqual(last.failingFiles, []);
});

test("dropGuardFindings: empty/missing summary yields nothing; maps names through rel", () => {
  assert.deepEqual(dropGuardFindings({}).files, []);
  assert.deepEqual(dropGuardFindings(null).messages, []);
  const g = dropGuardFindings({ droppedFiles: [{ file: "/r/a.mjs", enqueued: 5, ended: 1 }], lateErrorFiles: ["/r/b.mjs"] }, (f) => f.slice(3));
  assert.deepEqual(g.files, ["a.mjs", "b.mjs"]);
  assert.match(g.messages[0], /4 never reported/);
});
