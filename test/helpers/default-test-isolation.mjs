// Default test isolation (idea-1380): preloaded by `npm test` (via test/setup/hermetic.mjs) and imported by
// test/helpers/clean-env.mjs. Ensures a test that sets nothing cannot inherit live VIBESQUAD_*/VS_*/PASEO_*
// credentials/URLs/ports OR open a local TCP connection to the live VibeSquad server on :4180 (including from
// spawned child node processes via NODE_OPTIONS), while still allowing tests to spin up and talk to their own
// ephemeral localhost servers (port 0).
import { hermeticizeEnv } from "../../scripts/test-child-env.mjs";
import { ensureChildGuardNodeOptions, installLiveServerGuard } from "./live-server-guard.mjs";

export {
  ensureChildGuardNodeOptions,
  extractConnectTarget,
  getLocalInterfaceAddresses,
  installLiveServerGuard,
  isLocalHost,
  isLoopbackHost,
  LIVE_SERVER_BLOCKED_CODE,
  LIVE_SERVER_DEFAULT_PORT,
} from "./live-server-guard.mjs";

// Default preload behavior: scrub inherited live env, mark test run for grandchild guards, disable CLI model-drift
// probes, block local :4180, and propagate the socket guard to spawned child node processes via NODE_OPTIONS.
hermeticizeEnv(process.env);
process.env.VS_TEST_RUN = "1";
process.env.VS_NO_MODEL_DRIFT = "1";
installLiveServerGuard();
ensureChildGuardNodeOptions(process.env);
