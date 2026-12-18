import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runStudioScenario } from "../scripts/studio-scheduler-scenarios.mjs";

const execFileAsync = promisify(execFile);
const soakScript = fileURLToPath(new URL("../scripts/studio-scheduler-soak.mjs", import.meta.url));

test("1h: two authorized Deliver promises transfer one slot on block and resume from the saved checkpoint",
  () => runStudioScenario("1h"));

test("3h: five projects account for every promise across preemption, Explore stops, handoffs and restarts",
  () => runStudioScenario("3h"));

test("lifecycle: project switches, tangent capture, unanswered questions, Park and Hold here preserve position",
  () => runStudioScenario("lifecycle"));

test("pilot: @mod one-chat flip with forced Reject back to classic loses no work and leaves the sibling lane untouched", async () => {
  const result = await runStudioScenario("pilot");
  assert.ok(result.rollbackMs < 5000);
  assert.equal(result.reprimes, 1);
  assert.equal(result.lostWork, 0);
  assert.equal(result.realRegistryWrites, 0);
  assert.equal(result.restartsReconciled, 0);
  assert.equal(result.promisesAccounted, result.promisesStarted);
  assert.equal(result.leakedSlots, 0);
});

test("keepDir preserves scenario fixture state and rejects a non-empty directory", async () => {
  const parent = await mkdtemp(join(tmpdir(), "studio-scenario-keep-"));
  const keepDir = join(parent, "run");
  const originalTeamsFile = process.env.VIBESQUAD_TEAMS_FILE;
  try {
    const result = await runStudioScenario("1h", { keepDir });
    assert.equal(result.homeDir, resolve(keepDir));
    await access(join(keepDir, "teams.json"));
    await access(join(keepDir, "studio-scheduler", "state.json"));
    assert.equal(process.env.VIBESQUAD_TEAMS_FILE, originalTeamsFile);

    const nonEmpty = join(parent, "non-empty");
    await runStudioScenario("1h", { keepDir: nonEmpty });
    await assert.rejects(() => runStudioScenario("1h", { keepDir: nonEmpty }), /empty directory/);
  } finally {
    if (originalTeamsFile === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = originalTeamsFile;
    await rm(parent, { recursive: true, force: true });
  }
});

test("soak CLI --keep-dir validates the root and creates per-scenario subdirectories", async () => {
  const parent = await mkdtemp(join(tmpdir(), "studio-soak-keep-"));
  try {
    const emptyRoot = join(parent, "empty-root");
    const { stdout } = await execFileAsync(process.execPath,
      [soakScript, "--scenario", "all", "--keep-dir", emptyRoot, "--json"], { cwd: resolve(parent) });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.status, "PASS");
    assert.deepEqual((await readdir(emptyRoot)).sort(), ["1h", "3h", "lifecycle"]);
    await access(join(emptyRoot, "1h", "teams.json"));
    await access(join(emptyRoot, "3h", "teams.json"));
    await access(join(emptyRoot, "lifecycle", "teams.json"));

    const nonEmptyRoot = join(parent, "non-empty-root");
    await runStudioScenario("1h", { keepDir: nonEmptyRoot });
    const before = (await readdir(nonEmptyRoot)).sort();
    await assert.rejects(
      () => execFileAsync(process.execPath,
        [soakScript, "--scenario", "all", "--keep-dir", nonEmptyRoot, "--json"], { cwd: resolve(parent) }),
      error => error.code !== 0 && /--keep-dir must be an empty directory/.test(error.stderr));
    assert.deepEqual((await readdir(nonEmptyRoot)).sort(), before);
    for (const name of ["1h", "3h", "lifecycle"]) assert.equal(before.includes(name), false);

    await assert.rejects(
      () => execFileAsync(process.execPath,
        [soakScript, "--keep-dir", "   "], { cwd: resolve(parent) }),
      error => error.code !== 0 && /--keep-dir must not be empty/.test(error.stderr));
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
