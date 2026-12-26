// Test hermeticity (idea-248, idea-1380): import this FIRST in a test that runs a real RunnerClient/runner in-process.
// Drops the agent/session identity a shell inside an agent exports (VS_*, VIBESQUAD_*, PASEO_*), blocks accidental
// loopback connections to the live server on :4180, disables CLI model-drift probes, and keeps hermetic's temp
// VIBESQUAD_HOME / VIBESQUAD_RUNTIME_DIR / VIBESQUAD_TEST_LOCK_DIR / VS_QUIET_HOURS isolation (creating them if run
// standalone via `node --test <file>` without hermetic preloaded). Tests may still override VIBESQUAD_* after this import.
import "./default-test-isolation.mjs";
import { HERMETIC_ENV } from "../setup/hermetic.mjs";
for (const k of Object.keys(process.env)) {
  if (/^(VS_|VIBESQUAD_|PASEO_)/i.test(k) && !/^(VS_ALLOW_LIVE_SERVER|VS_ALLOW_REAL_HOME)$/i.test(k)) delete process.env[k];
}
Object.assign(process.env, HERMETIC_ENV);
process.env.VS_NO_MODEL_DRIFT = "1"; // e2e/Playwright servers (no NODE_TEST_CONTEXT) must not run the model drift probe against the real agy/opencode CLIs
