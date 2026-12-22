#!/usr/bin/env node
import { mkdir, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { assertKeepDirSafe, realRegistryPaths, registryFingerprints } from "./studio-scenario-guard.mjs";

const usage = `Usage: node scripts/studio-scheduler-soak.mjs [--scenario 1h|3h|lifecycle|pilot|routing|all]
       [--mode fake-clock|live] [--duration-min <minutes>] [--json]
       [--keep-dir <path>]

Live mode uses wall-clock pacing and isolated fixture state, with simulated runner
and restart commands. "all" excludes the opt-in pilot and routing. Defaults are 60, 180 and 60 minutes by scenario. "pilot" is the One Chat W1 @mod dry run
(flip to one-chat, forced Reject back to classic at 50%, fixture registry only; 60 minutes).
"routing" is the One Chat routing flip-gate (dispatch decisions, typed verdicts, retry cap, merge gate, revert-all; fixture only; prints ROUTING GATE: GREEN|RED).
--duration-min overrides the wall-clock duration per selected scenario.
--keep-dir preserves each scenario's fixture homeDir in the given empty directory
(for --scenario all, one subdirectory per scenario).`;

async function main() {
  const { values } = parseArgs({ options: {
    scenario: { type: "string", default: "all" },
    mode: { type: "string", default: "fake-clock" },
    "duration-min": { type: "string" },
    "keep-dir": { type: "string" },
    json: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log(usage);
    return;
  }
  const { scenario, mode, json, "duration-min": durationArg, "keep-dir": keepDirArg } = values;
  if (!["1h", "3h", "lifecycle", "pilot", "routing", "all"].includes(scenario)) throw new Error("Invalid --scenario");
  if (!["fake-clock", "live"].includes(mode)) throw new Error("Invalid --mode");
  if (keepDirArg !== undefined && keepDirArg.trim() === "") throw new Error("--keep-dir must not be empty");
  // Capture the operator's real registry config before hermetic.mjs replaces it, and fingerprint it before any setup.
  const realEnv = { ...process.env };
  const realBefore = await registryFingerprints(realRegistryPaths(realEnv));
  let keepRoot;
  if (keepDirArg !== undefined && keepDirArg.trim() !== "") {
    assertKeepDirSafe(keepDirArg, [realEnv]); // raw value: resolve() would drop ".." segments before the check
    keepRoot = resolve(keepDirArg);
    await mkdir(keepRoot, { recursive: true });
    if ((await readdir(keepRoot)).length !== 0) {
      throw new Error(`--keep-dir must be an empty directory: ${keepRoot}`);
    }
  }
  const duration = Number(durationArg);
  if (durationArg !== undefined && (mode !== "live" || !Number.isFinite(duration) || duration <= 0 ||
    duration * 60_000 > 2_147_483_647)) throw new Error("--duration-min requires live mode and a positive duration within the timer limit");

  // Load the same isolation as the acceptance suite before importing server modules.
  await import("../test/setup/hermetic.mjs");
  const { runStudioScenario, scenarioNames } = await import("./studio-scheduler-scenarios.mjs");
  const results = [];
  // The handoff coordinator emits timed diagnostics through console.log.
  const log = console.log;
  if (json) console.log = console.error;
  try {
    for (const name of scenario === "all" ? scenarioNames.filter(n => n !== "pilot" && n !== "routing" && n !== "wave") : [scenario]) {
      const liveMs = mode === "live" ? (durationArg === undefined ? (name === "3h" ? 180 : 60) : duration) * 60_000 : undefined;
      try {
        const keepDir = keepRoot === undefined ? undefined
          : scenario === "all" ? join(keepRoot, name) : keepRoot;
        const result = await runStudioScenario(name, { liveMs, keepDir, realEnv, realBefore });
        results.push({ status: "PASS", ...result, ...(liveMs !== undefined && { wallClockMinutes: liveMs / 60_000 }) });
      } catch (error) {
        results.push({ status: "FAIL", scenario: name, error: error.stack ?? String(error) });
      }
    }
  } finally {
    console.log = log;
  }
  const status = results.every(result => result.status === "PASS") ? "PASS" : "FAIL";
  if (json) console.log(JSON.stringify({ status, mode, results }, null, 2));
  else {
    for (const r of results) {
      if (r.status === "FAIL") console.error(`FAIL ${r.scenario} — ${r.error}`);
      else if (r.table) console.log(r.table);
      else console.log(`PASS ${r.scenario} — promises ${r.promisesAccounted}/${r.promisesStarted}, ` +
        `peak Deliver/Explore ${r.peakDeliver}/${r.peakExplore}, slot checks ${r.slotChecks}, leaks ${r.leakedSlots}, ` +
        `spend checks ${r.spendCapChecks}, overruns ${r.spendCapOverruns}, handoffs ${r.handoffs}, ` +
        `restarts ${r.restartsReconciled}, tip rejections ${r.restartTipRejections}, ` +
        `O1/O3/E17 ${r.telemetry.O1}/${r.telemetry.O3}/${r.telemetry.E17}` +
        (r.fixtureRollbackMs === undefined ? "" : `, fixture_rollback_ms ${r.fixtureRollbackMs} (fixture only; production timing: W2-3 drill), reprimes ${r.reprimes}, lost work ${r.lostWork}, ` +
          `real registry writes ${r.realRegistryWrites}, sibling policy: ${r.siblingPolicy}`));
    }
  }
  if (status === "FAIL") process.exitCode = 1;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
