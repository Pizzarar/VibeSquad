// Worker thread for the auto-sweep (server/worktree-autosweep.mjs runHeavyInWorker): runs one AUTOSWEEP_HEAVY step, whose
// git calls are synchronous, off the server's event loop, and posts { ok, value } or { ok: false, error } back.
import { parentPort, workerData } from "node:worker_threads";
import { AUTOSWEEP_HEAVY } from "./worktree-autosweep.mjs";

const { name, args } = workerData ?? {};
try {
  const fn = Object.hasOwn(AUTOSWEEP_HEAVY, name) ? AUTOSWEEP_HEAVY[name] : null;
  if (!fn) throw new Error(`unknown step ${name}`);
  // Review rn-7d380052aabd L3: a sweep that re-reads the roster before each scratch removal gets the sync runner roster
  // (loaded only then: the backend module graph is not needed by the other steps).
  // A failed load leaves no reader: the scratch removals are kept (live-cwd-unknown), the worktree sweep still runs.
  const extra = args?.refreshRoster
    ? {
        readRoster: await import("./backend/runner-backend.mjs").then(
          (m) => m.listRunnerAgentsSync,
          (e) => {
            console.warn(`[vibesquad] worktree-autosweep-worker: listRunnerAgentsSync import failed: ${e?.message ?? e}`);
            return null;
          },
        ),
      }
    : {};
  parentPort.postMessage({ ok: true, value: fn({ ...(args ?? {}), ...extra }) });
} catch (e) {
  parentPort.postMessage({ ok: false, error: String(e?.message ?? e) });
}
