// One server watcher for the subscription. Meter errors only affect this pool.
import path from "node:path";
import { vibesquadHome } from "./user-settings.mjs";
import { GROK_USAGE_POLL_INTERVAL_MS, GROK_USAGE_STATE_FILE, GrokUsageStateStore, LimitStore, createGrokUsagePoller } from "../runner/limits.mjs";

let active = null;

export function noteGrokRunEnded() {
  return active?.onRunEnd();
}

export function startGrokUsageWatcher({
  home, intervalMs = GROK_USAGE_POLL_INTERVAL_MS, env = process.env, poller,
  now = Date.now, spawnImpl, setIntervalFn = setInterval, clearIntervalFn = clearInterval,
} = {}) {
  if (env.VS_GROK_USAGE === "0") return { stop() {}, disabled: true };
  const dir = path.join(home || vibesquadHome(), "runner");
  const poll = poller ?? createGrokUsagePoller({
    limitStore: new LimitStore(path.join(dir, "limits.jsonl")),
    stateStore: new GrokUsageStateStore(path.join(dir, GROK_USAGE_STATE_FILE)),
    minIntervalMs: intervalMs, now, env, spawnImpl,
  });
  let stopped = false;
  const run = async (force) => {
    if (stopped) return null;
    try { return await poll({ force }); } catch { return null; }
  };
  const tick = () => run(false);
  const timer = setIntervalFn(() => void tick(), intervalMs);
  timer.unref?.();
  const handle = {
    tick,
    onRunEnd: () => run(true),
    stop() {
      stopped = true;
      clearIntervalFn(timer);
      poll.shutdown?.();
      if (active === handle) active = null;
    },
  };
  active = handle;
  void tick();
  return handle;
}
