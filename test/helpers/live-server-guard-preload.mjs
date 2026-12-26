// Child-process socket guard preload (idea-1380): injected via NODE_OPTIONS by default-test-isolation.mjs so
// spawned child node / cli/vs.mjs processes also block local :4180 without wiping test-supplied VIBESQUAD_*/VS_* env.
import { installLiveServerGuard } from "./live-server-guard.mjs";

installLiveServerGuard();
