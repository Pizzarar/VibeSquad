// idea-2854: the suite fails fast if cli/vs.mjs (or the server entry it imports) stops parsing or loading.
// TS2 63a39fff reached the Hub stack with cli/vs.mjs failing `node --check`; this is the full-suite half of the syntax gate
// (the hook half: server/syntax-guard.mjs).
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { test } from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const VS = join(ROOT, "cli", "vs.mjs");

test("cli/vs.mjs passes node --check", () => {
  const r = spawnSync(process.execPath, ["--check", VS], { encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
});

test("vs --help loads and exits 0", () => {
  const r = spawnSync(process.execPath, [VS, "--help"], { encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\bvs\b/);
});
