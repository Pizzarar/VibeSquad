// Child of runSyncAsync. Never accept force or drain overrides on the automated restart path.
import { resolve } from "node:path";
import { finishSync, parseSyncArgv, runRestartSync } from "./sync-runtime.mjs";

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const parsed = parseSyncArgv(process.argv.slice(2));
  if (parsed.error || parsed.force || parsed.ignoreDrain || parsed.dryRun || parsed.noBuild) {
    finishSync({ refused: parsed.error || "restart sync only accepts --tip, --require-ancestor, and --expected-base" });
  } else {
    try {
      finishSync(await runRestartSync(process.cwd(), parsed));
    } catch (err) {
      finishSync({ refused: `restart sync failed: ${err.message}` });
    }
  }
}
