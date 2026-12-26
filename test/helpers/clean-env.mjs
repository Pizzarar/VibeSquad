// Test hermeticity (idea-248, idea-1380): import this FIRST in a test that runs a real RunnerClient/runner in-process.
// Drops the agent/session identity a shell inside an agent exports (VS_*, VIBESQUAD_*, PASEO_*), blocks accidental
// loopback connections to the live server on :4180, and disables CLI model-drift probes. Tests then set the
// VIBESQUAD_* vars they need themselves, after this import.
import "./default-test-isolation.mjs";
for (const k of Object.keys(process.env)) {
  if (/^(VS_|VIBESQUAD_|PASEO_)/i.test(k) && !/^(VS_ALLOW_LIVE_SERVER|VS_ALLOW_REAL_HOME)$/i.test(k)) delete process.env[k];
}
process.env.VS_NO_MODEL_DRIFT = "1"; // e2e/Playwright servers (no NODE_TEST_CONTEXT) must not run the model drift probe against the real agy/opencode CLIs
