// The runner lifecycle event bus consumer (docs/lanes/runner-pilot/B11-hook-inventory.md): one subscription to the RunnerBackend's
// log-derived events (`created`, `turn_started`, `turn_ended`) that feeds the plugin hook host, so runner agents get the same
// agent.created / agent.turn_started / agent.turn_ended behaviour (labels, digest, handoff, A4 retry, lead wakeups) Paseo agents get
// from the Paseo daemon. Runs once, in the VS server process; Paseo agents never reach it (their events are not runner events).
import { mergeWakeFields } from "../../runner/wake-record.mjs";
import { snapshotWake, withExactWakeOrigins } from "../wake-origin.mjs";
import { sharedRunnerBackend } from "./index.mjs";
import { isRunnerId, logHooksUnavailable } from "./runner-backend.mjs";

const HOOK_FOR = {
  created: "agent.created",
  archived: "agent.archived",
  closed: "agent.closed",
  abandoned: "agent.abandoned",
  turn_started: "agent.turn_started",
  turn_ended: "agent.turn_ended",
  upstream_exit: "agent.upstream_exit", // idea-504: one-time respawn of a worker that died on an upstream model-API failure
};

let active = null;

/**
 * Attach the watcher-enabled hook host to `runner` and forward its lifecycle events. Idempotent per backend.
 * `startWatcher:false` keeps the log.jsonl wakeup watcher off (tests).
 *
 * The baseline and the subscription happen synchronously (before the first await), so call this BEFORE anything else can open the
 * shared event stream (the push watcher): events that arrive while the plugin is still loading are buffered, then drained in order.
 * Hook emits run one at a time in event order, so a lead's `created` (ord, retire predecessor) finishes before the next agent's.
 */
export async function startRunnerLifecycle({ runner = sharedRunnerBackend(), startWatcher = true, deps } = {}) {
  if (active?.runner === runner) return active.ready;
  active?.stop(); // sync: nothing may yield before the baseline and subscription below
  active = null;
  const baseline = runner.enableCatchUp();
  let host = null;
  let stopped = false;
  const buffer = [];
  let chain = Promise.resolve();
  const dispatch = ([hook, payload, origin]) => {
    chain = chain.then(() => (stopped ? undefined : withExactWakeOrigins(origin, () => host.emit(hook, payload)))).catch(() => {});
  };
  const off = runner.subscribeEvents((ev) => {
    const hook = HOOK_FOR[ev.kind];
    if (!hook || !isRunnerId(ev.agentId)) return;
    const payload = { agent: ev.agent, agentId: ev.agentId };
    if (ev.kind === "closed") payload.failed = ev.failed;
    if (ev.kind === "turn_ended") {
      Object.assign(payload, {
        turnId: ev.turnId,
        outcome: ev.outcome,
        ...(ev.ts !== undefined ? { ts: ev.ts } : {}),
      });
    }
    if (ev.kind === "abandoned" && ev.ts !== undefined) payload.ts = ev.ts;
    if (ev.kind === "upstream_exit") Object.assign(payload, { error: ev.error, ts: ev.ts });
    if (ev.kind === "upstream_exit" && (ev.quota || ev.quotaExhausted)) return; // W4: turn_ended owns the scheduler hand-off
    // Archive/close events may carry only an event stamp. A snapshot-only
    // event must still have a verifiable source, including during catch-up.
    const origin = mergeWakeFields(
      ev.agent ? snapshotWake(ev.agentId, ev.agent) : null,
      ev.wakeVersion != null || !ev.agent ? snapshotWake(ev.agentId, { ...ev, id: ev.agentId }) : ev,
    );
    if (host) dispatch([hook, payload, origin]);
    else buffer.push([hook, payload, origin]);
  });
  const cur = { runner, host: null, stop: () => { stopped = true; off(); runner.detachHooks(); }, ready: null };
  active = cur;
  cur.ready = (async () => {
    try {
      await baseline; // the hwm / turn baseline must be complete before any event is replayed or dispatched
      host = await runner.attachHooks({ startWatcher, deps });
      if (!host) throw new Error("runner lifecycle hook host was not attached");
    } catch (err) {
      // Loud, stop buffering, and let a later start retry from scratch.
      logHooksUnavailable(err);
      buffer.length = 0;
      cur.stop();
      if (active === cur) active = null;
      throw err;
    }
    cur.host = host;
    for (const item of buffer.splice(0)) dispatch(item);
    return cur;
  })();
  return cur.ready;
}

export async function stopRunnerLifecycle() {
  const cur = active;
  active = null;
  cur?.stop();
}
