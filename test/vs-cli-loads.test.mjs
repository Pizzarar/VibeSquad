// idea-2854: the suite fails fast if cli/vs.mjs (or the server entry it imports) stops parsing or loading.
// TS2 63a39fff reached the Hub stack with cli/vs.mjs failing `node --check`; this is the full-suite half of the syntax gate
// (the hook half: server/syntax-guard.mjs).
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { commandAgentVerb, parseArgs } from "../cli/vs.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const VS = join(ROOT, "cli", "vs.mjs");

test("cli/vs.mjs passes node --check", () => {
  const r = spawnSync(process.execPath, ["--check", VS], { encoding: "utf8", timeout: 30000 });
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
});

test("vs --help loads, exits 0 and documents branch previews", () => {
  const r = spawnSync(process.execPath, [VS, "--help"], { encoding: "utf8", timeout: 30000 });
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\bvs\b/);
  assert.match(r.stdout, /^    preview <branch> .*pinned preview.*Hit repros are limited to node <script in the branch> or npm test\|run <script>$/m);
});

test("idea-3867 L3: help and lead usage explain the limits of --force for handoff", () => {
  const help = spawnSync(process.execPath, [VS, "--help"], { encoding: "utf8", timeout: 30000 });
  assert.ifError(help.error);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /For a healthy self-handoff, --force still requires --reason/);
  assert.match(help.stdout, /--reason "<why>" if wedged or the owner asked/);

  const usage = spawnSync(process.execPath, [VS, "lead"], { encoding: "utf8", timeout: 30000 });
  assert.ifError(usage.error);
  assert.equal(usage.status, 1, usage.stdout + usage.stderr);
  assert.match(usage.stderr, /For a healthy self-handoff, --force still requires --reason/);
});

test("idea-3867 L5: lead handoff requires text for an explicit --reason", async () => {
  const argv = ["lead", "handoff"];
  assert.throws(() => parseArgs([...argv, "--reason"]), /--reason needs a value/);
  assert.throws(() => parseArgs([...argv, "--reason", "--force"]), /--reason needs a value/);
  assert.throws(() => parseArgs(["--reason", "--force", ...argv]), /--reason needs a value/);
  const valid = parseArgs([...argv, "--reason", "the owner asked", "--force"]);
  assert.equal(valid.reason, "the owner asked");
  assert.equal(valid.force, true);
  assert.equal(parseArgs([...argv, "--reason=--force was requested"]).reason, "--force was requested");

  for (const reason of [true, "", "   "]) {
    await assert.rejects(
      commandAgentVerb("lead", { _: ["handoff"], reason }, () => assert.fail("unexpected handoff request")),
      /--reason needs a non-empty explanation/,
    );
  }
});
