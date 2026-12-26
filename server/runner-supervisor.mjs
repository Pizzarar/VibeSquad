// The VS server is the runner's only owner : it starts the runner at boot and restarts it, with backoff,
// if it dies. Everyone else (MCP sidecars, the vs CLI, runner-api) only connects and gets RUNNER_DOWN when it is not up.
//
// It also keeps the runner's code live: the runner reports a content hash of its own runner/*.mjs files on /health, and this
// supervisor hashes the runtime runner/ dir on disk the same way each tick. When they differ (and there are no running turns)
// it restarts the runner, so a build -> sync-runtime actually goes live without quitting VibeSquad (RR1).
import { rmSync } from "node:fs";
import path from "node:path";
import { logRunnerMetric } from "./backend/runner-backend.mjs";
import { readDiscovery } from "./backend/runner-client.mjs";
import { pidAlive, readLock } from "../runner/lock.mjs";
import { killTree } from "./proc-tree.mjs";
import { hashRunnerFiles } from "../runner/server.mjs";
import { RUNNING, heldListFromHealth } from "./restart-request.mjs";

/** The runtime runner/ dir the live runner was started from (same repo root as this server). */
export const runtimeRunnerDir = () => path.resolve(import.meta.dirname, "..", "runner");

/** Start the runner at boot unless VIBESQUAD_START_RUNNER=0. */
export function shouldSuperviseRunner(env = process.env) {
  const v = String(env?.VIBESQUAD_START_RUNNER ?? "").trim().toLowerCase();
  return !(v === "0" || v === "false");
}

/** Owner-confirmed forced restart (Unstick, after it killed the old runner tree and cleared runner.lock): the start still goes through the owner. */
export function restartRunner(owner, opts = {}) {
  return owner.startOwned(opts);
}

/**
 * Kill the runner process tree, clear whatever blocks a fresh start, and force a start through the owner. A hard kill skips
 * the runner's shutdown() (which would log an `exit` for every live agent), so a mid-turn agent keeps its session and stays
 * resumable as "lost" via the existing park/resume path. Used by the supervisor (hash change) and the owner's "Restart runner".
 * Single-flight per owner: a concurrent caller (a supervisor tick and an Unstick forced restart) awaits the same in-flight
 * restart instead of starting a second kill/startOwned, so it can never kill the freshly started runner.
 */
const restarts = new WeakMap(); // owner -> in-flight restart promise

/**
 * Single-flight per owner: run `fn` once. A concurrent caller (a supervisor/forced restart and an Unstick hung-runner
 * restart) gets the same in-flight promise instead of starting a second run, so a restart can never kill the freshly
 * started runner or spawn a duplicate. While it runs, `owner.rc.restarting` holds the promise: the in-process RunnerClient
 * holds new calls (and retries a read the kill reset) until the new runner is up, instead of failing with ECONNRESET.
 */
export function oncePerOwner(owner, fn) {
  const inflight = restarts.get(owner);
  if (inflight) return inflight;
  const rc = owner?.rc;
  const p = Promise.resolve().then(fn).finally(() => {
    if (restarts.get(owner) === p) restarts.delete(owner);
    if (rc && rc.restarting === p) rc.restarting = null;
  });
  restarts.set(owner, p);
  if (rc) rc.restarting = p;
  return p;
}

export function restartRunnerNow(owner, { alive = pidAlive, waitMs = 3000, kill = (pid) => killTree(pid, { sync: true }), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  return oncePerOwner(owner, async () => {
    const home = owner.rc.home;
    const disc = readDiscovery(home);
    const pid = disc?.pid;
    if (Number.isInteger(pid) && pid > 0) {
      kill(pid);
      const end = Date.now() + waitMs;
      while (alive(pid) && Date.now() < end) await sleep(50);
      // Only delete if they still name the pid we killed: superviseRunner may have started a new runner meanwhile.
      if (readLock(path.join(home, "runner.lock"))?.pid === pid) rmSync(path.join(home, "runner.lock"), { force: true });
      if (readDiscovery(home)?.pid === pid) rmSync(path.join(home, "runner.json"), { force: true });
    }
    await owner.startOwned({ force: true });
    return true;
  });
}

/**
 * idea-786: the one busy gate for every runner restart that kills the runner (RR1's hash restart, the owner's "Restart runner").
 * Busy = an open turn on /health (`running`), an idle agent holding background work (`held`), or a live, unarchived agent whose
 * listed status is running-ish (restart-request RUNNING: running, initializing, starting, working, queued), so a turn /health
 * does not count yet still counts. No /health body, or neither /health's count nor the agent list answered, is unknown: busy,
 * never idle. `ids` names the busy agents (listed running + held) for the log and the owner's UI.
 */
export function runnerBusy(health, agents) {
  const okNum = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0;
  const turns = okNum(health?.running) ? health.running : null;
  const listed = Array.isArray(agents)
    ? agents.filter((a) => a && !a.archivedAt && RUNNING.has(String(a.status ?? "").toLowerCase())).map((a) => String(a.id))
    : null;
  const heldIds = (heldListFromHealth(health)?.ids ?? []).map(String);
  const held = Math.max(okNum(health?.held) ? health.held : 0, heldIds.length);
  const unknown = !health || (turns === null && listed === null);
  const running = Math.max(turns ?? 0, listed?.length ?? 0);
  return { busy: unknown || running > 0 || held > 0, unknown, running, held, ids: [...new Set([...(listed ?? []), ...heldIds])] };
}

/** "runner restart pending: <what>, waiting for them to finish" text for a busy gate. */
export function busyText(gate) {
  return [gate.unknown ? "running turns unknown" : gate.running > 0 ? `${gate.running} running turn(s)` : null, gate.held > 0 ? `${gate.held} agent(s) holding background work` : null].filter(Boolean).join(", ");
}

const idleRestarts = new WeakMap(); // owner -> { at }: an owner "Restart runner" armed while agents were busy (idea-786)

/**
 * idea-786: the owner's "Restart runner" while the runner is busy. Never cancels or kills: it arms a restart that superviseRunner
 * fires on its first tick where runnerBusy() is idle (the same gate as RR1's hash restart). Returns false if one was already armed.
 */
export function restartWhenIdle(owner, at = Date.now()) {
  if (idleRestarts.has(owner)) return false;
  idleRestarts.set(owner, { at });
  return true;
}

/** The armed owner restart ({ at }) or null. */
export const pendingIdleRestart = (owner) => idleRestarts.get(owner) ?? null;

/** idea-870: how long the runner keeps new turns queued for a restart the server is about to do (the kill takes ~3 s at most). */
export const RESTART_GATE_TTL_MS = 30_000;

/**
 * idea-870: close the runner's restart gate (runner/server.mjs POST /restart-gate). The runner checks idle and closes the gate
 * in one synchronous step, so no turn can start between that check and our kill; while closed, a new turn queues and the next
 * runner replays it. -> { gated: true } | { busy: true, running, held, ids } (a turn started since our runnerBusy check) |
 * { gated: false, legacy: true } (a runner without the route, or a runner that is down: nothing to gate, restart as before) |
 * { busy: true, unknown: true, error } (no answer we can trust, e.g. a timeout: never kill on that).
 */
export async function closeRestartGate(owner, { ttlMs = RESTART_GATE_TTL_MS } = {}) {
  try {
    const r = await owner.rc.request("POST", "/restart-gate", { ttlMs });
    if (r?.gated === true) return { gated: true };
    return {
      gated: false,
      busy: true,
      running: r?.running ?? null,
      held: r?.held ?? null,
      ids: Array.isArray(r?.ids) ? r.ids : [],
      ...(r?.drain ? { drain: r.drain } : {}),
    };
  } catch (e) {
    if (e?.status === 404 || e?.status === 0 || (e?.transport && !e?.timedOut)) return { gated: false, legacy: true };
    return { gated: false, busy: true, unknown: true, ids: [], error: String(e?.message ?? e) };
  }
}

/** idea-870: reopen the gate after a restart that did not happen (best effort: it lapses on its own after the TTL). */
export function openRestartGate(owner) {
  return Promise.resolve().then(() => owner.rc.request("DELETE", "/restart-gate")).then(() => true, () => false);
}

/**
 * idea-870: the one way the supervisor and the owner's "Restart runner" kill a runner they found idle. A turn can start in the
 * ms between runnerBusy() and the kill (the 9aa9be4e worker note), so the idle check is repeated by the runner itself while it
 * closes its restart gate, and only a closed gate (or a runner too old to have one) is killed. A restart already in flight is
 * joined, never gated (the gate would land on its fresh runner). -> { restarted: true } | { restarted: false, gate }.
 */
export async function restartIfStillIdle(owner, { gate = closeRestartGate, open = openRestartGate, restart = (o) => restartRunnerNow(o) } = {}) {
  if (owner?.rc?.restarting) { await restart(owner); return { restarted: true, joined: true }; }
  const g = await gate(owner);
  if (g.busy) return { restarted: false, gate: g };
  try {
    await restart(owner);
  } catch (e) {
    if (g.gated) await open(owner);
    throw e;
  }
  return { restarted: true };
}

/**
 * `owner`: { startOwned(): Promise<boolean>, rc: { healthy(): Promise<boolean>, home } } (a RunnerBackend).
 * Checks every `checkMs`; when the runner is down it starts it, and after a failed start waits longer (backoff, capped).
 * When it is up it also compares the runner's reported code hash against the runtime runner/ dir and restarts it once the
 * hash differs AND there are zero running turns AND no idle agent holds background work (a held park: a suite or build its
 * CLI left running, which the kill would cut; idea-88). It restarts at most once per distinct disk hash (no restart loop), and it
 * never treats an unknown running count as zero (it waits, or derives it from the agent list). A runner build without the
 * `held` field predates the count and is gated on running turns alone. While the runner reports an active `vs restart` drain the
 * hash restart is deferred: that restart stops the runner gracefully itself (idea-375). The idle check is runnerBusy() (idea-786:
 * /health turns + held work + every running-ish agent on the list); an owner restart armed by restartWhenIdle() fires through
 * the same gate, hash or not.
 */
export function superviseRunner(owner, {
  checkMs = 5000,
  minBackoffMs = 1000,
  maxBackoffMs = 60000,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  healthInfo = (o) => o.rc.request("GET", "/health").then((h) => ({ hash: h.hash, running: h.running, held: h.held, drain: h.drain ?? null })).catch(() => null),
  agentList = (o) => Promise.resolve().then(() => o.listAgents()).then((a) => (Array.isArray(a) ? a : null), () => null),
  runningCount = (o) => agentList(o).then((agents) => (agents ? agents.filter((a) => a.status === "running").length : null)),
  diskHash = () => hashRunnerFiles(runtimeRunnerDir()),
  restart = (o) => restartIfStillIdle(o), // idea-870: the runner re-checks idle under its restart gate; { restarted: false } = busy again
  log = logRunnerMetric,
} = {}) {
  let stopped = false;
  let timer = null;
  let backoff = minBackoffMs;
  let pendingLogged = false;
  let restartedFor = null; // the disk hash we already restarted for (restart at most once per distinct hash)
  let gaveUpLogged = false; // "still stale after restart" logged once per stuck hash
  let drainLogged = false; // "deferred to vs restart" logged once per drain
  let gateDrainLogged = false; // "restart gate busy (drain active)" logged once per drain
  let diskHashErrorLogged = false; // "closure hash unavailable" logged once per outage
  const tick = async () => {
    let delay = checkMs;
    try {
      if (!(await owner.rc.healthy())) {
        pendingLogged = false;
        const up = await owner.startOwned();
        if (up) idleRestarts.delete(owner); // a fresh start already loads the runtime code: an armed owner restart is done
        if (up) backoff = minBackoffMs;
        else {
          delay = backoff;
          backoff = Math.min(backoff * 2, maxBackoffMs);
        }
      } else {
        backoff = minBackoffMs;
        const disk = diskHash();
        const health = await healthInfo(owner);
        const hash = health?.hash;
        // Fail safe: if the disk closure hash cannot be computed (null/empty), skip stale-hash restarts so a broken or
        // mid-sync disk tree never kills a healthy live runner. Explicit owner-armed restarts still run.
        let stale = false;
        if (typeof disk !== "string" || !disk) {
          if (!diskHashErrorLogged) {
            diskHashErrorLogged = true;
            log("runner restart: runtime runner closure hash unavailable (fail safe; skipping stale-hash check)");
          }
        } else {
          diskHashErrorLogged = false;
          // A runner whose /health has no hash field (old build) is stale; so is a hash that differs from the runtime files.
          stale = typeof hash !== "string" || hash !== disk;
        }
        if (!health?.drain) gateDrainLogged = false;
        if (!health?.drain || health.drain.kind === "request") drainLogged = false;
        const wanted = idleRestarts.get(owner) ?? null; // idea-786: the owner's "Restart runner", armed while busy
        if (!stale && !wanted) {
          pendingLogged = false;
        } else {
          // Running turns: /health's count, unioned with every running-ish agent on the list (idea-786). An old build lacks
          // `running`, so derive it; unknown on both sides is busy (never zero).
          const agents = await agentList(owner);
          let h = health;
          if (health && !(typeof health.running === "number" && Number.isFinite(health.running) && health.running >= 0)) {
            const derived = await runningCount(owner); // number | null
            if (typeof derived === "number") h = { ...health, running: derived };
          }
          const gate = runnerBusy(h, agents);
          // idea-375: a `vs restart` drain is active (scripts/restart-runtime.mjs sets it before waiting for idle). That restart
          // owns the stop: it sends the graceful token /shutdown the moment the runner is idle, which saves the fold index. The
          // RR1 hard kill raced it (01:22:33.821Z, 2 ms after the restart saw idle): no graceful stop, no shutdown fold-index
          // save, and the replacement it started was then tree-killed with the server. Defer while the drain lasts (TTL-bound, so
          // a crashed restart cannot block RR1 for good); the restart replaces the runner with the new code anyway.
          // idea-476: a restart REQUEST's drain (kind 'request': vs restart not running yet) does not defer; only vs restart's own.
          const drain = health?.drain && typeof health.drain === "object" && health.drain.kind !== "request" ? health.drain : null;
          if (drain) {
            if (!drainLogged) {
              drainLogged = true;
              log(`runner restart deferred: vs restart drain active (${drain.reason || "no reason"}), it stops the runner gracefully`);
            }
          } else if (gate.busy) {
            if (!pendingLogged) {
              pendingLogged = true;
              const who = gate.ids.length ? ` (${gate.ids.slice(0, 8).join(", ")}${gate.ids.length > 8 ? ", ..." : ""})` : "";
              log(`runner restart pending: ${busyText(gate)}, waiting for them to finish${who}${wanted ? " [owner restart armed]" : ""}`);
            }
          } else {
            pendingLogged = false;
            // idea-870: a turn that started after runnerBusy() keeps the runner (the gate's own idle check says busy): no
            // kill, the armed owner restart stays armed and the hash restart is retried on a later idle tick.
            const raced = (r) => {
              if (r?.restarted !== false) return false;
              pendingLogged = true;
              if (wanted) idleRestarts.set(owner, wanted);
              const g = r.gate ?? {};
              if (g.drain) {
                if (!gateDrainLogged) {
                  gateDrainLogged = true;
                  log(`runner restart pending: drain active (${g.drain.kind || "restart"}${g.drain.reason ? `: ${g.drain.reason}` : ""}), nothing killed, waiting for drain to finish${wanted ? " [owner restart armed]" : ""}`);
                }
                return true;
              }
              log(`runner restart pending: the runner turned busy before the kill (${g.unknown ? `restart gate unanswered: ${g.error ?? "unknown"}` : `${g.running ?? "?"} running, ${g.held ?? "?"} held${g.ids?.length ? `: ${g.ids.slice(0, 8).join(", ")}` : ""}`}), nothing killed, waiting for them to finish${wanted ? " [owner restart armed]" : ""}`);
              return true;
            };
            if (wanted) {
              idleRestarts.delete(owner);
              gaveUpLogged = false;
              log("runner restart: owner restart armed while busy, runner idle now, restarting");
              if (!raced(await restart(owner))) restartedFor = disk;
            } else if (disk === restartedFor) {
              if (!gaveUpLogged) {
                gaveUpLogged = true;
                log("runner restart: restarted for this code but the runner still reports a different hash; giving up until the runtime changes");
              }
            } else {
              gaveUpLogged = false;
              log("runner restart: runtime runner code changed, restarting");
              if (!raced(await restart(owner))) restartedFor = disk;
            }
          }
        }
      }
    } catch {
      delay = backoff;
      backoff = Math.min(backoff * 2, maxBackoffMs);
    }
    if (stopped) return;
    timer = setTimer(tick, delay);
    timer.unref?.();
  };
  const first = tick();
  return {
    ready: first,
    stop() {
      stopped = true;
      clearTimer(timer);
    },
  };
}
