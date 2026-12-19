import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));

test("vs CLI passes Node's syntax check", () => {
  const result = spawnSync(process.execPath, ["--check", cli], { encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test("vs --help exits successfully and documents branch previews", () => {
  const result = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^    preview <branch> .*pinned preview.*Hit repros are limited to node <script in the branch> or npm test\|run <script>$/m);
});
