import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runStudioScenario } from "../scripts/studio-scheduler-scenarios.mjs";

test("1h: two authorized Deliver promises transfer one slot on block and resume from the saved checkpoint",
  () => runStudioScenario("1h"));

test("3h: five projects account for every promise across preemption, Explore stops, handoffs and restarts",
  () => runStudioScenario("3h"));

test("lifecycle: project switches, tangent capture, unanswered questions, Park and Hold here preserve position",
  () => runStudioScenario("lifecycle"));

test("keepDir preserves scenario fixture state and rejects a non-empty directory", async () => {
  const parent = await mkdtemp(join(tmpdir(), "studio-scenario-keep-"));
  const keepDir = join(parent, "run");
  try {
    const result = await runStudioScenario("1h", { keepDir });
    assert.equal(result.homeDir, resolve(keepDir));
    await access(join(keepDir, "teams.json"));
    await access(join(keepDir, "studio-scheduler", "state.json"));

    const nonEmpty = join(parent, "non-empty");
    await runStudioScenario("1h", { keepDir: nonEmpty });
    await assert.rejects(() => runStudioScenario("1h", { keepDir: nonEmpty }), /empty directory/);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
