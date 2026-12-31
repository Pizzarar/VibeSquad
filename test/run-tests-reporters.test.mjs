import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

test("queued targeted runs keep spec output without TestsStream listener warnings", () => {
  const env = {
    ...process.env,
    NODE_OPTIONS: "--trace-warnings",
    VS_TEST_ORPHAN_GUARD: "0",
  };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [
    "scripts/run-tests.mjs", "--queue", "test/fixtures/drop-guard/clean.fixture.mjs",
  ], { cwd: root, env, encoding: "utf8", timeout: 30_000 });

  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /ℹ pass [1-9]\d*/);
  assert.doesNotMatch(result.stderr, /MaxListenersExceededWarning:[^\r\n]*\bTestsStream\b/);
});
