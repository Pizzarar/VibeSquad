// OpenCode Go usage poller (usa-93), modelled on the usa-66 credit guard (server/credit-guard.mjs):
// one server poller, every 30 min, plus a poll when a Go run ends (still at most one call per 30 min). Samples land in
// <home>/runner/limits.jsonl as provider `opencode-go` (windows 5h / weekly / monthly) through LimitStore, the outcome in
// <home>/runner/opencode-go-usage.json. `status: rate-limited` only shows the Go chip as capped: the cap file stays
// @mod G1's job. Failures back off and log one redacted warning; nothing here throws.
import path from "node:path";
import { vibesquadHome } from "./user-settings.mjs";
import { GO_USAGE_POLL_INTERVAL_MS, GO_USAGE_STATE_FILE, GoUsageStateStore, LimitStore, createOpencodeGoUsagePoller } from "../runner/limits.mjs";

let active = null;

/** Called by the runner backend when an `opencode-go` run exits: one extra poll, throttled to the 30 min minimum. */
export function noteGoRunEnded() {
  try { void active?.onRunEnd(); } catch { /* best effort */ }
}

/** Start the watcher. VS_GO_USAGE=0 opts out. All I/O injectable for tests. */
export function startOpencodeGoUsageWatcher({
  home,
  intervalMs = GO_USAGE_POLL_INTERVAL_MS,
  env = process.env,
  poller,
  fetchImpl,
  resolveKey,
  warn,
  now = Date.now,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  if (env.VS_GO_USAGE === "0") return { stop() {}, tick: async () => null, onRunEnd: async () => null, disabled: true };
  const dir = path.join(home || vibesquadHome(), "runner");
  const poll = poller ?? createOpencodeGoUsagePoller({
    limitStore: new LimitStore(path.join(dir, "limits.jsonl")),
    stateStore: new GoUsageStateStore(path.join(dir, GO_USAGE_STATE_FILE)),
    minIntervalMs: intervalMs, now, fetchImpl, resolveKey, env, ...(warn ? { warn } : {}),
  });
  let stopped = false;
  const run = async (force) => {
    if (stopped) return null;
    try { return await poll({ force }); } catch { return null; }
  };
  const tick = () => run(true);
  const onRunEnd = () => run(false);
  const timer = setIntervalFn(() => void tick(), intervalMs);
  timer.unref?.();
  void tick();
  const handle = {
    tick,
    onRunEnd,
    stop: () => {
      stopped = true;
      clearIntervalFn(timer);
      poll.shutdown?.();
      if (active === handle) active = null;
    },
  };
  active = handle;
  return handle;
}
