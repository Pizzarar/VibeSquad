// Watch sets (docs/PLAN_COMPLETION_DIGEST_RELAY.md W1): registry, state machine, one-shot fire, persistence across a restart,
// stall pings, retired-owner reroute, and the hold-back of watched items from the normal per-event wakes.
import assert from "node:assert/strict";
import fsDefault from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { finishSlot, readLast, recordDied, suitePaths } from "../scripts/suite-lock.mjs";
import { RunnerBackend, toTimeline } from "../server/backend/runner-backend.mjs";
import { addWatch, cancelWatch, classifyItem, createWatchEngine, listWatches, reownWatches, reownWatchesAsync, watchesPath, DIGEST_MERGE_MAX, SUITE_LOCK_FILE, SUITE_RESULT_FILE, FINAL_TOTAL_CAP, completedTurnText, finalsBlock, finalsTextFor, itemVerdict, verdictBlock, maskVerdictWords, agentVerdictRole, stepSet } from "../server/watch-sets.mjs";

const T0 = Date.parse("2026-11-10T12:00:00.000Z");
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "vs-watch-"));
  const home = join(dir, "home");
  const tmp = join(dir, "tmp");
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true, mode: 0o700 }); // the watcher refuses suite files from a group/other-open dir (checkTestLockDir)
  return { dir, home, tmp, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * An engine on a fake clock that records every delivery. Like the plugin's flushWake, the fake marks each ping attempted
 * (`attempt: false` = the server died before the send: the ping stays unattempted and is re-offered).
 */
function engineFor(sb, { clock, attempt = true, ...opts } = {}) {
  const delivered = [];
  const c = clock ?? { t: T0 };
  const engine = createWatchEngine({
    home: sb.home,
    tmpdir: sb.tmp,
    now: () => c.t,
    alive: (pid) => pid === 111,
    deliver: (d) => {
      delivered.push(d);
      if (attempt) engine.markAttempted([d.key], d.owner);
    },
    retryMs: 0,
    ...opts,
  });
  engine.start();
  return { engine, delivered, clock: c };
}

const cleanSnapshot = id => ({ id, status: "idle", wakeVersion: 1, wakeOrigins: [] });
const suiteEngineFor = (sb, opts) => engineFor(sb, { getAgent: cleanSnapshot, ...opts });

const agentEv = (id, status, extra = {}) => ({ kind: "status", agentId: id, agent: { ...cleanSnapshot(id), status, labels: { role: "worker" }, ...extra } });
const doneEntry = (agent, at, text = "PASS: shipped", refs = []) => ({ ts: iso(at), agent, lane: "vibesquad", type: "done", text, refs });

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

test("addWatch / listWatches / cancelWatch: persisted to <home>/watches.json, validated, filterable", () => {
  const sb = sandbox();
  try {
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }, { kind: "agent", ref: "w-1" }, { kind: "suite" }] }, { home: sb.home, now: T0 });
    assert.match(id, /^w-[0-9a-f]{8}$/);
    const file = watchesPath({ home: sb.home });
    assert.equal(file, join(sb.home, "watches.json"));
    const doc = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(doc.sets.length, 1);
    assert.equal(doc.sets[0].stallMin, 15, "stallMin defaults to 15");
    assert.deepEqual(doc.sets[0].items.map((i) => `${i.kind}:${i.ref}:${i.state}`), ["agent:w-1:waiting", "suite::waiting"], "duplicate items collapse");
    addWatch({ owner: "lead-2", team: "other", lane: "x", items: [{ kind: "restart" }], stallMin: 5 }, { home: sb.home, now: T0 });
    assert.equal(listWatches({ owner: "lead-1" }, { home: sb.home }).length, 1);
    assert.equal(listWatches({ team: "other" }, { home: sb.home })[0].status, "armed");
    assert.equal(listWatches({}, { home: sb.home }).length, 2);

    assert.throws(() => addWatch({ owner: "", items: [{ kind: "suite" }] }, { home: sb.home }), /owner/);
    assert.throws(() => addWatch({ owner: "a", items: [] }, { home: sb.home }), /item/);
    assert.throws(() => addWatch({ owner: "a", items: [{ kind: "agent" }] }, { home: sb.home }), /ref/);
    assert.throws(() => addWatch({ owner: "a", items: [{ kind: "bogus", ref: "x" }] }, { home: sb.home }), /kind/);
    assert.throws(() => addWatch({ owner: "a", items: [{ kind: "suite" }], stallMin: 0 }, { home: sb.home }), /stallMin/);

    assert.deepEqual(cancelWatch(id, "lead-1", { home: sb.home, now: T0 + 1 }), { ok: true, id });
    assert.equal(listWatches({ owner: "lead-1" }, { home: sb.home }).length, 0, "cancelled hidden by default");
    const after = listWatches({ owner: "lead-1", all: true }, { home: sb.home })[0];
    assert.equal(after.status, "cancelled");
    assert.equal(after.cancelledBy, "lead-1");
    assert.equal(cancelWatch("w-nope", "x", { home: sb.home }).ok, false);
    assert.equal(existsSync(`${file}.lock`), false, "the lock is released");
  } finally {
    sb.cleanup();
  }
});

test("a corrupt registry is never overwritten", () => {
  const sb = sandbox();
  try {
    writeFileSync(watchesPath({ home: sb.home }), "{not json", "utf8");
    assert.throws(() => addWatch({ owner: "a", items: [{ kind: "suite" }] }, { home: sb.home }));
    assert.equal(readFileSync(watchesPath({ home: sb.home }), "utf8"), "{not json");
  } finally {
    sb.cleanup();
  }
});

// ---------------------------------------------------------------------------
// State machine + one-shot fire
// ---------------------------------------------------------------------------

test("completion: exactly one ping when every item is done (idle AND a report after registration); never again", async () => {
  const sb = sandbox();
  try {
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }, { kind: "agent", ref: "w-2" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = engineFor(sb);
    engine.onRunnerEvent(agentEv("w-1", "running"));
    engine.onRunnerEvent(agentEv("w-2", "running"));
    // A report from before registration never counts.
    engine.onLogEntry("vibesquad", doneEntry("w-1", T0 - 1000, "PASS: old"));
    // w-1 reports mid-turn: not done until it is idle.
    engine.onLogEntry("vibesquad", doneEntry("w-1", T0 + 1000, "PASS: w1 shipped"));
    clock.t = T0 + 2000;
    await engine.tick();
    assert.equal(delivered.length, 0, "w-1 is still running");
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    await engine.tick();
    assert.equal(engine.get(id).items[0].state, "done");
    assert.equal(delivered.length, 0, "w-2 still pending: no ping");
    engine.onRunnerEvent(agentEv("w-2", "idle"));
    // The digest's verdict (author is a digest agent, refs the worker) is w-2's report.
    engine.onRunnerEvent({ kind: "agent", agent: { id: "dg-2", status: "idle", labels: { role: "worker", digestFor: "w-2" } } });
    engine.onLogEntry("vibesquad", doneEntry("dg-2", T0 + 3000, "PASS: w2 verified", ["w-2"]));
    clock.t = T0 + 4000;
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].key, `${id}#done`);
    assert.match(delivered[0].text, /complete: all 2 items done/);
    assert.match(delivered[0].text, /w1 shipped/);
    assert.match(delivered[0].text, /w2 verified/);
    const set = engine.get(id);
    assert.ok(set.firedAt, "firedAt persisted");
    assert.equal(set.pings.length, 1);
    // More events and ticks: a fired set never re-fires.
    engine.onLogEntry("vibesquad", doneEntry("w-1", T0 + 5000, "PASS: again"));
    for (let i = 0; i < 3; i++) {
      clock.t += 20 * MIN;
      await engine.tick();
    }
    assert.equal(delivered.length, 1);
    assert.equal(engine.get(id).pings.length, 1);
  } finally {
    sb.cleanup();
  }
});

test("a lead's own done that refs a worker is not the worker's report", async () => {
  const sb = sandbox();
  try {
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: T0 });
    const { engine, delivered } = engineFor(sb);
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    engine.onRunnerEvent({ kind: "agent", agent: { id: "lead-2", status: "idle", labels: { role: "lead" } } });
    assert.deepEqual(engine.onLogEntry("vibesquad", doneEntry("lead-2", T0 + 1000, "PASS: merged w-1", ["w-1"])), [id], "taken (held)…");
    await engine.tick();
    assert.equal(engine.get(id).items[0].state, "waiting", "…but it does not complete the item");
    assert.equal(delivered.length, 0);
  } finally {
    sb.cleanup();
  }
});

test("exactly once across a restart: firedAt is persisted before the send; an unattempted ping is redelivered (not re-fired), an attempted one never again", async () => {
  const sb = sandbox();
  try {
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: T0 });
    const a = engineFor(sb, { attempt: false });
    a.engine.onRunnerEvent(agentEv("w-1", "idle"));
    a.engine.onLogEntry("vibesquad", doneEntry("w-1", T0 + 1000));
    a.clock.t = T0 + 2000;
    await a.engine.tick();
    assert.equal(a.delivered.length, 1);
    const firedAt = JSON.parse(readFileSync(watchesPath({ home: sb.home }), "utf8")).sets[0].firedAt;
    assert.ok(firedAt, "fire decision is on disk before anything was sent");

    // "Crash" before the send: a fresh engine (server restart) redelivers the SAME ping once, and does not fire a second one.
    const b = engineFor(sb, { clock: { t: T0 + 10 * MIN }, attempt: false });
    b.engine.onRunnerEvent(agentEv("w-1", "idle"));
    await b.engine.tick();
    assert.equal(b.delivered.length, 1);
    assert.equal(b.delivered[0].key, a.delivered[0].key);
    assert.equal(b.engine.get(id).pings.length, 1, "no second fire");
    assert.equal(b.engine.get(id).firedAt, firedAt);
    b.engine.markAttempted([b.delivered[0].key], "lead-1");
    b.engine.markDelivered([b.delivered[0].key], "lead-1");

    // After the attempt: restart again, nothing is offered, ever.
    const c = engineFor(sb, { clock: { t: T0 + 60 * MIN } });
    c.engine.onRunnerEvent(agentEv("w-1", "closed", { lost: true }));
    await c.engine.tick();
    await c.engine.tick();
    assert.equal(c.delivered.length, 0);
    const ping = c.engine.get(id).pings[0];
    assert.ok(ping.attemptedAt && ping.deliveredAt);
    assert.equal(ping.to, "lead-1");
  } finally {
    sb.cleanup();
  }
});

test("idea-2540: a lead can recover from a lost roster or poll snapshot before watch pings", async () => {
  const sb = sandbox();
  try {
    const refs = ["rn-mod14", "rn-mod15"];
    const { id } = addWatch({ owner: "lead-1", items: refs.map((ref) => ({ kind: "agent", ref })) }, { home: sb.home, now: T0 });
    const snapshots = new Map(refs.map((ref) => [ref, { id: ref, status: "closed", lost: true, resumable: true, labels: { role: "lead" } }]));
    const { engine, delivered, clock } = engineFor(sb, {
      getAgent: async (ref) => {
        if (ref === refs[0]) throw new Error("runner reconnecting");
        return snapshots.get(ref);
      },
    });
    engine.onRunnerEvent({ kind: "roster", agents: [snapshots.get(refs[0])] });
    await engine.tick();
    assert.deepEqual(delivered, []);
    assert.ok(engine.get(id).items.every((item) => item.state === "waiting"));

    clock.t += 2_000;
    engine.onRunnerEvent(agentEv(refs[0], "running", { labels: { role: "lead" } }));
    snapshots.set(refs[1], { id: refs[1], status: "idle", labels: { role: "lead" } });
    // The second lead's recovery event was missed. The confirmation read must see the current idle snapshot.
    clock.t += 10_000;
    await engine.tick();
    assert.deepEqual(engine.get(id).items.map((item) => [item.state, item.phase]), [["waiting", "running"], ["waiting", "idle"]]);
    assert.deepEqual(delivered, []);
  } finally {
    sb.cleanup();
  }
});

test("idea-2540: fresh reads confirm lost and missing agents, while archived agents retain their status", async () => {
  const sb = sandbox();
  try {
    const refs = ["lost", "missing", "deleted", "archived"];
    const { id } = addWatch({ owner: "lead-1", items: refs.map((ref) => ({ kind: "agent", ref })) }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = engineFor(sb, {
      getAgent: async (ref) => {
        if (ref === "lost") {
          if (clock.t === T0 + 10_000) throw new Error("runner temporarily unavailable");
          return { id: ref, status: "closed", lost: true, resumable: true };
        }
        if (ref === "archived") return { id: ref, status: "closed", lost: true, archivedAt: iso(T0) };
        return null; // definitive not found
      },
    });
    engine.onRunnerEvent(agentEv("deleted", "running"));
    await engine.tick();
    assert.deepEqual(engine.get(id).items.map((item) => item.reason), [undefined, undefined, undefined, "archived"]);

    clock.t += 10_000;
    await engine.tick();
    assert.deepEqual(engine.get(id).items.map((item) => item.reason), [undefined, "lost", "lost", "archived"]);

    clock.t += 10_000;
    await engine.tick();
    assert.deepEqual(engine.get(id).items.map((item) => item.reason), ["lost", "lost", "lost", "archived"]);
    assert.match(delivered.at(-1).text, /agent lost: STALLED \(lost\)/);
  } finally {
    sb.cleanup();
  }
});

test("idea-2540: a lost watch stalls when confirmation reads remain unavailable", async () => {
  const sb = sandbox();
  try {
    const refs = ["read-error", "no-snapshot"];
    const { id } = addWatch({ owner: "lead-1", items: refs.map((ref) => ({ kind: "agent", ref })), stallMin: 1 }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = engineFor(sb, {
      getAgent: async (ref) => {
        if (ref === "read-error") throw new Error("runner unavailable");
        return undefined;
      },
    });
    engine.onRunnerEvent({ kind: "roster", agents: refs.map((ref) => ({ id: ref, status: "closed", lost: true })) });
    clock.t = T0 + 1_000;
    await engine.tick();
    assert.deepEqual(engine.get(id).items.map(({ state, phase, phaseSince }) => [state, phase, phaseSince]),
      refs.map(() => ["waiting", "recovering", iso(T0)]));

    clock.t = T0 + MIN;
    await engine.tick();
    assert.equal(delivered.length, 0);

    clock.t += 1;
    await engine.tick();
    assert.deepEqual(engine.get(id).items.map(({ state, phase, reason }) => [state, phase, reason]),
      refs.map(() => ["stalled", "closed", "lost"]));
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /agent read-error: STALLED \(lost\)/);
    assert.match(delivered[0].text, /agent no-snapshot: STALLED \(lost\)/);
  } finally {
    sb.cleanup();
  }
});

test("idea-2540: a confirmation read uses the clock after the runner responds", async () => {
  const sb = sandbox();
  try {
    const ref = "w-1";
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref }] }, { home: sb.home, now: T0 });
    const clock = { t: T0 };
    const { engine, delivered } = engineFor(sb, {
      clock,
      getAgent: async () => {
        await Promise.resolve();
        clock.t += 1_000;
        return { id: ref, status: "closed", lost: true };
      },
    });
    await engine.tick();
    assert.equal(engine.get(id).items[0].phaseSince, iso(T0 + 1_000));
    assert.equal(delivered.length, 0);

    clock.t = T0 + 10_000;
    await engine.tick();
    assert.equal(clock.t, T0 + 11_000);
    assert.equal(engine.get(id).items[0].reason, "lost");
    assert.equal(delivered.length, 1);
  } finally {
    sb.cleanup();
  }
});

test("concurrent ticks fire once", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: T0 });
    const { engine, delivered } = engineFor(sb);
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    engine.onLogEntry("vibesquad", doneEntry("w-1", T0 + 1));
    await Promise.all([engine.tick(), engine.tick(), engine.tick()]);
    await engine.tick();
    assert.equal(delivered.length, 1);
  } finally {
    sb.cleanup();
  }
});

test("stall: one ping per stalled item (all in one message), the set stays armed, and completes when the rest finishes", async () => {
  const sb = sandbox();
  try {
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }, { kind: "agent", ref: "w-2" }, { kind: "agent", ref: "w-3" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = engineFor(sb);
    engine.onRunnerEvent(agentEv("w-1", "running"));
    engine.onRunnerEvent(agentEv("w-2", "running"));
    engine.onRunnerEvent(agentEv("w-3", "running"));
    // A restart cuts w-1 and w-2: both lost at once -> ONE stall ping naming both.
    engine.onRunnerEvent({ kind: "roster", agents: [{ id: "w-1", status: "closed", lost: true, resumable: true }, { id: "w-2", status: "closed", lost: true, resumable: true }] });
    clock.t = T0 + 1000;
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].pingKey, "stall-1");
    assert.match(delivered[0].text, /agent w-1 stalled \(lost\), agent w-2 stalled \(lost\)/);
    assert.match(delivered[0].text, /agent w-3: running/);
    let set = engine.get(id);
    assert.equal(set.firedAt, undefined, "still armed");
    // Still lost on later ticks: no second stall ping for the same items.
    clock.t += 5 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 1);
    // w-1 is resumed, then stalls again (error): still no second ping for w-1 (once per item).
    engine.onRunnerEvent(agentEv("w-1", "running"));
    await engine.tick();
    engine.onRunnerEvent(agentEv("w-1", "error"));
    await engine.tick();
    assert.equal(delivered.length, 1);
    // w-3 finishes: every item is settled and something finished since the stall ping -> the one completion ping.
    engine.onRunnerEvent(agentEv("w-3", "idle"));
    engine.onLogEntry("vibesquad", doneEntry("w-3", clock.t + 1, "PASS: w3"));
    clock.t += 1000;
    await engine.tick();
    assert.equal(delivered.length, 2);
    assert.equal(delivered[1].pingKey, "done");
    assert.match(delivered[1].text, /finished: 1 done, 2 still stalled \(of 3\)/);
    set = engine.get(id);
    assert.ok(set.firedAt);
  } finally {
    sb.cleanup();
  }
});

test("a missed event does not hang the set: a silent running agent, an idle one with no report, and a never-seen one stall after stallMin", async () => {
  const sb = sandbox();
  try {
    const { id } = addWatch({ owner: "lead-1", stallMin: 15, items: [{ kind: "agent", ref: "w-run" }, { kind: "agent", ref: "w-idle" }, { kind: "agent", ref: "w-ghost" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = engineFor(sb);
    engine.onRunnerEvent(agentEv("w-run", "running"));
    engine.onRunnerEvent(agentEv("w-idle", "idle"));
    await engine.tick();
    clock.t = T0 + 14 * MIN;
    engine.onRunnerEvent({ kind: "timeline", agentId: "w-run" }); // activity keeps w-run's clock fresh
    await engine.tick();
    assert.equal(delivered.length, 0, "inside stallMin");
    clock.t = T0 + 16 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /w-idle stalled \(idle-no-report\)/);
    assert.match(delivered[0].text, /w-ghost stalled \(no-events\)/);
    assert.doesNotMatch(delivered[0].text, /w-run stalled/);
    clock.t = T0 + 30 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 2);
    assert.match(delivered[1].text, /w-run stalled \(silent\)/);
    assert.equal(engine.get(id).firedAt, undefined);
  } finally {
    sb.cleanup();
  }
});

test("a missed status event is repaired by the periodic re-read (getAgent)", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: T0 });
    const status = { "w-1": "running" };
    const { engine, delivered, clock } = engineFor(sb, { getAgent: async (id) => ({ id, status: status[id], labels: { role: "worker" } }) });
    engine.onLogEntry("vibesquad", doneEntry("w-1", T0 + 1000));
    await engine.tick(); // seeded from getAgent: running
    assert.equal(delivered.length, 0);
    status["w-1"] = "idle"; // the idle event never arrives
    clock.t = T0 + 2 * MIN; // past the re-read interval
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].pingKey, "done");
  } finally {
    sb.cleanup();
  }
});

test("blocker entry and permission wait stall the item; a blocker after the stall ping is not taken over", async () => {
  const sb = sandbox();
  try {
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }, { kind: "agent", ref: "w-2" }] }, { home: sb.home, now: T0 });
    const { engine, delivered } = engineFor(sb);
    engine.onRunnerEvent(agentEv("w-1", "running"));
    engine.onRunnerEvent(agentEv("w-2", "running", { requiresAttention: true, pendingPermissions: [{ id: "p1", toolName: "Bash" }] }));
    const blk = { ts: iso(T0 + 1000), agent: "w-1", lane: "vibesquad", type: "blocker", text: "need creds", refs: [] };
    assert.deepEqual(engine.onLogEntry("vibesquad", blk), [id]);
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /w-1 stalled \(blocked\)/);
    assert.match(delivered[0].text, /need creds/);
    assert.match(delivered[0].text, /w-2 stalled \(blocked \(permission\)\)/);
    assert.deepEqual(engine.onLogEntry("vibesquad", { ...blk, ts: iso(T0 + 2000), text: "still blocked" }), [], "already pinged: normal wake");
  } finally {
    sb.cleanup();
  }
});

test("idea-110: requiresAttention without a pending permission is not 'blocked (permission)'; a resolved permission clears it", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }, { kind: "agent", ref: "w-2" }] }, { home: sb.home, now: T0 });
    const { engine, delivered } = engineFor(sb);
    // w-1: attention flag set for a non-permission reason (empty pending list).
    engine.onRunnerEvent(agentEv("w-1", "running", { requiresAttention: true, pendingPermissions: [] }));
    // w-2: permission requested, then answered (the agent event after it carries an empty list).
    engine.onRunnerEvent(agentEv("w-2", "running", { requiresAttention: true, pendingPermissions: [{ id: "p1" }] }));
    engine.onRunnerEvent({ kind: "permission", agentId: "w-2", request: { id: "p1", toolName: "Bash" } });
    engine.onRunnerEvent(agentEv("w-2", "running", { requiresAttention: false, pendingPermissions: [] }));
    await engine.tick();
    assert.equal(delivered.length, 0, "neither agent is blocked on a permission");
  } finally {
    sb.cleanup();
  }
});

test("idea-216: an ACP auto-resolved permission (event carries a snapshot with no pending permission) never reads 'blocked (permission)'", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", stallMin: 15, items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = engineFor(sb);
    engine.onRunnerEvent(agentEv("w-1", "running", { pendingPermissions: [] }));
    // request + resolved are logged back to back; the fetch behind the request already shows no pending permission.
    engine.onRunnerEvent({ kind: "permission", agentId: "w-1", agent: { id: "w-1", status: "running", labels: { role: "worker" }, pendingPermissions: [] }, request: { id: "p1", toolName: "Edit" } });
    clock.t = T0 + 20 * MIN;
    await engine.tick();
    assert.doesNotMatch(delivered.map((d) => d.text).join("\n"), /blocked \(permission\)/);
  } finally {
    sb.cleanup();
  }
});

test("unit-watch-false-stall-2 A: idle after a turn with a final assistant message is done, in round 1 and after a re-prompt", async () => {
  const sb = sandbox();
  try {
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: T0 });
    let text = "";
    const { engine, delivered, clock } = engineFor(sb, { lastMessage: async () => text });
    engine.onRunnerEvent(agentEv("w-1", "running"));
    engine.onRunnerEvent({ kind: "turn_started", agentId: "w-1" });
    text = "round 1 report";
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    engine.onRunnerEvent({ kind: "turn_ended", agentId: "w-1" });
    clock.t = T0 + 20 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].pingKey, "done", "round 1: no STALLED ping");
    assert.match(delivered[0].text, /round 1 report/);
    // Second set, the same worker re-prompted for a fix round that ends with a final message.
    const second = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: clock.t });
    engine.onRunnerEvent({ kind: "turn_started", agentId: "w-1" });
    engine.onRunnerEvent(agentEv("w-1", "running"));
    text = "PASS 0/0/0 ea0c2bc";
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    engine.onRunnerEvent({ kind: "turn_ended", agentId: "w-1" });
    clock.t += 20 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 2);
    assert.equal(delivered[1].pingKey, "done", "round 2: no STALLED ping");
    assert.match(delivered[1].text, /PASS 0\/0\/0 ea0c2bc/);
    assert.notEqual(second.id, id);
  } finally {
    sb.cleanup();
  }
});

test("unit-watch-false-stall-2 A (review H1): round 1's final text does not complete a set created after it, even when tick() runs before the re-prompt's turn_started", async () => {
  const sb = sandbox();
  try {
    const clock = { t: T0 };
    let text = "round 1 report";
    const { engine, delivered } = engineFor(sb, { clock, lastMessage: async () => text });
    engine.onRunnerEvent(agentEv("w-1", "running"));
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    clock.t = T0 + 5 * MIN;
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: clock.t });
    await engine.tick(); // before the re-prompt's turn_started: the old text must not count
    assert.equal(delivered.length, 0);
    assert.equal(engine.get(id).items[0].state, "waiting");
    clock.t += MIN;
    engine.onRunnerEvent({ kind: "turn_started", agentId: "w-1" });
    engine.onRunnerEvent(agentEv("w-1", "running"));
    text = "round 2 report";
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    engine.onRunnerEvent({ kind: "turn_ended", agentId: "w-1" });
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /round 2 report/);
  } finally {
    sb.cleanup();
  }
});

test(
  "unit-watch-false-stall-2 A (review H2): a user_message after the last assistant message makes the watch's final text empty (stale), not done",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-1", mk("lead-1", "lead")],
      ["w-1", mk("w-1", "worker")],
    ]);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: now - 1000 });
    let entries = [{ item: { type: "assistant_message", text: "old report" } }, { item: { type: "user_message", text: "fix round" } }];
    const h = await pluginHarness(sb, agents, { timelineFor: () => entries });
    try {
      h.watch.onRunnerEvent(agentEv("w-1", "running"));
      await h.watch.tick();
      assert.equal(h.watch.get(id).items[0].state, "waiting", "stale text before the user message is not a report");
      entries = [{ item: { type: "user_message", text: "fix round" } }, { item: { type: "assistant_message", text: "new report" } }];
      h.watch.onRunnerEvent({ kind: "turn_ended", agentId: "w-1" }); // re-read
      await h.watch.tick();
      assert.equal(h.watch.get(id).items[0].state, "done");
    } finally {
      h.stop();
    }
  }),
);

test("unit-watch-false-stall-2 A (review R2): turn started BEFORE the watch was added, ends after: final text is done", async () => {
  const sb = sandbox();
  try {
    const clock = { t: T0 };
    let text = "round 1 report";
    const { engine, delivered } = engineFor(sb, { clock, lastMessage: async () => text });
    engine.onRunnerEvent({ kind: "turn_started", agentId: "w-1" }); // T1
    engine.onRunnerEvent(agentEv("w-1", "running"));
    clock.t = T0 + 5 * MIN;
    addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: clock.t }); // T2
    clock.t += MIN; // T3
    text = "PASS 0/0/0 final";
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    engine.onRunnerEvent({ kind: "turn_ended", agentId: "w-1" });
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].pingKey, "done");
    assert.match(delivered[0].text, /PASS 0\/0\/0 final/);
  } finally {
    sb.cleanup();
  }
});

test("unit-watch-false-stall-2 A: an idle worker with no final message still stalls idle-no-report", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = engineFor(sb, { lastMessage: async () => "" });
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    await engine.tick(); // starts the idle clock
    clock.t = T0 + 20 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /idle-no-report/);
  } finally {
    sb.cleanup();
  }
});

test("unit-watch-false-stall-2 B (idea-171): a permission event with an empty pendingPermissions, and a stale flag after the turn moves on, is not 'blocked (permission)'", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }, { kind: "agent", ref: "w-2" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = engineFor(sb);
    // w-1: the permission event carries a snapshot whose pending list is already empty (answered before we saw it).
    engine.onRunnerEvent({ kind: "permission", agentId: "w-1", agent: { id: "w-1", status: "running", labels: { role: "worker" }, pendingPermissions: [] } });
    // w-2: real permission, answered; only id-only events (no snapshot) follow, then the next turn.
    engine.onRunnerEvent(agentEv("w-2", "running", { pendingPermissions: [{ id: "p1" }] }));
    engine.onRunnerEvent({ kind: "permission", agentId: "w-2", request: { id: "p1" } });
    engine.onRunnerEvent({ kind: "turn_started", agentId: "w-2" });
    clock.t = T0 + MIN;
    await engine.tick();
    assert.equal(delivered.length, 0, "neither is blocked on a permission");
  } finally {
    sb.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Suite + restart items (W3 / restart-runtime contracts, from fixtures)
// ---------------------------------------------------------------------------

// Tier A review M1 (forge 11-23): the suite files live in a shared /tmp. A dir another user could write (open mode, a symlink)
// must read as no result, so a forged PASS never satisfies a suite item; once the dir is private again it counts.
test("suite item: a last-run record in a group/other-open or symlinked lock dir is ignored", { skip: process.platform === "win32" && "POSIX modes" }, async () => {
  const sb = sandbox();
  try {
    const pass = JSON.stringify({ agentId: "rn-runner", pid: 111, startedAt: iso(T0 + 1000), full: true, files: [], finishedAt: iso(T0 + 2000), tests: 5, pass: 5, fail: 0, failingFiles: [] });
    // A symlinked dir pointing at a dir holding a PASS record.
    const real = join(sb.dir, "elsewhere");
    mkdirSync(real, { mode: 0o700 });
    writeFileSync(join(real, SUITE_RESULT_FILE), pass);
    const link = join(sb.dir, "linked");
    symlinkSync(real, link);
    const a = addWatch({ owner: "lead-1", items: [{ kind: "suite", ref: "rn-runner" }] }, { home: sb.home, now: T0 });
    const viaLink = suiteEngineFor({ ...sb, tmp: link }, { clock: { t: T0 + 3000 } });
    await viaLink.engine.tick();
    assert.equal(viaLink.delivered.length, 0, "a symlinked lock dir is not read");
    viaLink.engine.stop?.();
    // The sandbox's own dir, opened up to group/other.
    writeFileSync(join(sb.tmp, SUITE_RESULT_FILE), pass);
    chmodSync(sb.tmp, 0o775);
    const { engine, delivered, clock } = suiteEngineFor(sb, { clock: { t: T0 + 3000 } });
    await engine.tick();
    assert.equal(delivered.length, 0, "an open lock dir is not read");
    assert.notEqual(engine.get(a.id).items[0].state, "done");
    chmodSync(sb.tmp, 0o700);
    clock.t += 1000;
    await engine.tick();
    assert.equal(engine.get(a.id).items[0].state, "done", "the same record counts from a private dir");
    assert.match(delivered[0]?.text ?? "", /suite \(rn-runner, pid 111\): done — PASS 5\/5 pass/);
  } finally {
    sb.cleanup();
  }
});

test("suite watches ignore foreign and unidentified full runs unless explicitly watching any", async () => {
  const sb = sandbox();
  try {
    const watch = (ref) => addWatch({ owner: "rn-lead", items: [{ kind: "suite", ref }] }, { home: sb.home, now: T0 }).id;
    const bound = watch("rn-lead");
    const any = watch("");
    const { engine, delivered, clock } = suiteEngineFor(sb);
    const finish = async (pid, agentId) => {
      const startedAt = ++clock.t;
      const rec = { agentId, pid, startedAt, finishedAt: ++clock.t, full: true, tests: 5, pass: 5, fail: 0 };
      writeFileSync(join(sb.tmp, SUITE_RESULT_FILE), JSON.stringify(rec));
      await engine.tick();
    };
    await finish(111, "rn-other");
    assert.deepEqual(delivered.map((d) => d.setId), [any]);
    await finish(222);
    assert.equal(engine.get(bound).items[0].state, "waiting");
    assert.equal(delivered.length, 1);
    await finish(333, "rn-lead");
    assert.deepEqual(delivered.map((d) => d.setId), [any, bound]);
    assert.match(delivered[0].text, /suite \(rn-other, pid 111\): done — PASS/);
    assert.match(delivered[1].text, /suite \(rn-lead, pid 333\): done — PASS/);
  } finally {
    sb.cleanup();
  }
});

test("suite item: PASS record = done, FAIL record = done-with-FAIL (pinged), dead holder with no result = stall, died record = stall", async () => {
  const sb = sandbox();
  try {
    const resultFile = join(sb.tmp, SUITE_RESULT_FILE);
    const lockFile = join(sb.tmp, SUITE_LOCK_FILE);
    // FAIL with another item still pending -> a stall-type ping reporting the FAIL.
    const a = addWatch({ owner: "lead-1", items: [{ kind: "suite", ref: "rn-runner" }, { kind: "agent", ref: "w-1" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = suiteEngineFor(sb);
    engine.onRunnerEvent(agentEv("w-1", "running"));
    writeFileSync(lockFile, JSON.stringify({ pid: 111, agentId: "rn-runner", startedAt: T0 + 1000, full: true, files: [] }));
    clock.t = T0 + 20 * MIN; // a live holder never stalls, however long it runs
    engine.onRunnerEvent({ kind: "timeline", agentId: "w-1" });
    await engine.tick();
    assert.equal(engine.get(a.id).items[0].phase, "running");
    assert.equal(delivered.length, 0);
    // Another agent's result is not ours.
    writeFileSync(resultFile, JSON.stringify({ agentId: "rn-other", pid: 222, startedAt: iso(T0 + 1), full: true, files: [], finishedAt: iso(clock.t), tests: 10, pass: 10, fail: 0, failingFiles: [] }));
    await engine.tick();
    assert.equal(delivered.length, 0);
    writeFileSync(resultFile, JSON.stringify({ agentId: "rn-runner", pid: 111, startedAt: iso(T0 + 1000), full: true, files: [], finishedAt: iso(clock.t + 1), tests: 1200, pass: 1198, fail: 2, failingFiles: ["test/a.test.mjs"] }));
    rmSync(lockFile);
    clock.t += 1000;
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /suite \(rn-runner, pid 111\) FAIL/);
    assert.match(delivered[0].text, /1198\/1200 pass, 2 fail; failing: test\/a\.test\.mjs/);
    assert.equal(engine.get(a.id).firedAt, undefined);

    // Dead holder, no result (a park / kill of the suite runner) -> stall.
    const b = addWatch({ owner: "lead-2", items: [{ kind: "suite" }] }, { home: sb.home, now: clock.t });
    writeFileSync(lockFile, JSON.stringify({ pid: 999, agentId: "rn-x", startedAt: clock.t + 10, full: true, files: [] }));
    clock.t += 1000;
    await engine.tick();
    const bp = delivered.filter((d) => d.setId === b.id);
    assert.equal(bp.length, 1);
    assert.match(bp[0].text, /stalled \(holder-dead\)/);

    // W3's died record for the stolen holder -> stall; then a PASS rerun -> done -> completion.
    const c = addWatch({ owner: "lead-3", items: [{ kind: "suite", ref: "rn-y" }] }, { home: sb.home, now: clock.t });
    rmSync(lockFile);
    writeFileSync(resultFile, JSON.stringify({ agentId: "rn-y", pid: 333, startedAt: iso(clock.t), full: true, files: [], finishedAt: iso(clock.t + 5), died: true }));
    clock.t += 1000;
    await engine.tick();
    assert.match(delivered.filter((d) => d.setId === c.id)[0].text, /stalled \(died\)/);
    writeFileSync(resultFile, JSON.stringify({ agentId: "rn-y", pid: 334, startedAt: iso(clock.t), full: true, files: [], finishedAt: iso(clock.t + 5), tests: 5, pass: 5, fail: 0, failingFiles: [] }));
    clock.t += 1000;
    await engine.tick();
    const cp = delivered.filter((d) => d.setId === c.id);
    assert.equal(cp.length, 2);
    assert.match(cp[1].text, /complete: all 1 item done/);
    assert.match(cp[1].text, /PASS 5\/5 pass, 0 fail/);
  } finally {
    sb.cleanup();
  }
});

test("suite item: only a full run started after registration counts; a queued 17-test run that overwrites the full run's record never reads green", async () => {
  const sb = sandbox();
  try {
    const resultFile = join(sb.tmp, SUITE_RESULT_FILE);
    const lockFile = join(sb.tmp, SUITE_LOCK_FILE);
    const partial = (at, extra = {}) => ({ agentId: "rn-w", pid: 555, startedAt: at, finishedAt: at + 30_000, full: false, files: ["test/watch-sets.test.mjs"], tests: 17, pass: 17, fail: 0, failingFiles: [], ...extra });
    const full = (at, extra = {}) => ({ agentId: "rn-full", pid: 444, startedAt: at, finishedAt: at + 10 * MIN, full: true, files: [], tests: 1300, pass: 1300, fail: 0, failingFiles: [], ...extra });

    // (a) Partial PASS records (one with full:false, one old record with no `full` field) never satisfy the item.
    const a = addWatch({ owner: "lead-a", items: [{ kind: "suite" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = suiteEngineFor(sb);
    writeFileSync(resultFile, JSON.stringify(partial(T0 + 1000)));
    clock.t = T0 + 2 * MIN;
    await engine.tick();
    const { full: _f, files: _x, ...legacy } = partial(T0 + 2000);
    writeFileSync(resultFile, JSON.stringify(legacy));
    await engine.tick();
    assert.equal(delivered.length, 0, "no ping from a partial run");
    assert.equal(engine.get(a.id).items[0].state, "waiting");
    // A partial run holding the lock is not "our suite running" either.
    writeFileSync(lockFile, JSON.stringify({ pid: 111, agentId: "rn-w", startedAt: T0 + 3000, full: false, files: ["x"] }));
    await engine.tick();
    assert.equal(engine.get(a.id).items[0].phase, "queued");
    rmSync(lockFile);

    // (b) A full run that finished BEFORE registration does not count.
    writeFileSync(resultFile, JSON.stringify(full(T0 - 20 * MIN)));
    await engine.tick();
    assert.equal(delivered.length, 0, "a full run that finished before the watch is not ours");

    // (c) The full run FAILs, then a queued 17-test run PASSes and overwrites the record: the FAIL stands, no green.
    const b = addWatch({ owner: "lead-b", items: [{ kind: "suite" }, { kind: "agent", ref: "w-1" }] }, { home: sb.home, now: clock.t });
    engine.onRunnerEvent(agentEv("w-1", "running"));
    writeFileSync(resultFile, JSON.stringify(full(clock.t + 1000, { pass: 1298, fail: 2, failingFiles: ["test/x.test.mjs"] })));
    clock.t += 11 * MIN;
    engine.onRunnerEvent({ kind: "timeline", agentId: "w-1" });
    await engine.tick();
    let bp = delivered.filter((d) => d.setId === b.id);
    assert.equal(bp.length, 1);
    assert.match(bp[0].text, /suite \(rn-full, pid 444\) FAIL/);
    writeFileSync(resultFile, JSON.stringify(partial(clock.t)));
    clock.t += MIN;
    engine.onRunnerEvent({ kind: "timeline", agentId: "w-1" });
    await engine.tick();
    assert.equal(engine.get(b.id).items[0].state, "fail", "the partial run did not replace the full run's verdict");
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    engine.onLogEntry("vibesquad", doneEntry("w-1", clock.t + 1, "PASS: w1"));
    clock.t += 1000;
    await engine.tick();
    bp = delivered.filter((d) => d.setId === b.id);
    assert.equal(bp.length, 2);
    assert.match(bp[1].text, /finished: 1 done, 1 FAIL/);
    assert.match(bp[1].text, /suite \(rn-full, pid 444\): FAIL — FAIL 1298\/1300/);
    assert.doesNotMatch(bp[1].text, /17\/17|complete: all/);

    // (d) The full run is still going (or not yet seen) when the 17-test run's PASS lands: waiting, not green; the full PASS then completes it.
    const c = addWatch({ owner: "lead-c", items: [{ kind: "suite" }] }, { home: sb.home, now: clock.t });
    const fullStart = clock.t + 1000;
    writeFileSync(lockFile, JSON.stringify({ pid: 111, agentId: "rn-full", startedAt: fullStart, full: true, files: [] }));
    writeFileSync(resultFile, JSON.stringify(partial(clock.t + 2000)));
    clock.t += 5 * MIN;
    await engine.tick();
    assert.equal(delivered.filter((d) => d.setId === c.id).length, 0);
    assert.equal(engine.get(c.id).items[0].phase, "running");
    rmSync(lockFile);
    writeFileSync(resultFile, JSON.stringify(full(fullStart)));
    clock.t += MIN;
    await engine.tick();
    const cp = delivered.filter((d) => d.setId === c.id);
    assert.equal(cp.length, 1);
    assert.match(cp[0].text, /complete: all 1 item done/);
    assert.match(cp[0].text, /PASS 1300\/1300/);

    // (e) A died record for a full run is a stall; a died partial run is ignored.
    const d = addWatch({ owner: "lead-d", items: [{ kind: "suite" }] }, { home: sb.home, now: clock.t });
    writeFileSync(resultFile, JSON.stringify({ agentId: "rn-w", pid: 556, startedAt: clock.t + 10, full: false, files: ["x"], died: true }));
    clock.t += MIN;
    await engine.tick();
    assert.equal(delivered.filter((x) => x.setId === d.id).length, 0, "a died partial run is not our suite");
    writeFileSync(resultFile, JSON.stringify({ agentId: "rn-full", pid: 445, startedAt: clock.t, full: true, files: [], died: true }));
    clock.t += MIN;
    await engine.tick();
    const dp = delivered.filter((x) => x.setId === d.id);
    assert.equal(dp.length, 1);
    assert.match(dp[0].text, /suite \(rn-full, pid 445\) stalled \(died\)/);
  } finally {
    sb.cleanup();
  }
});

// idea-1402 / idea-2662 / idea-3088 (round 3): a result counts when it finished or died after arming (whenever it started); the
// newest full record in either folder is judged, and a partial record's `lastFull` keeps the previous full result.
const NOW = Date.now();
const FULL = (pid, extra = {}) => ({ pid, agentId: "rn-a", startedAt: NOW - 5 * MIN, full: true, files: [], ...extra });
const PART = (pid) => ({ pid, agentId: "rn-p", startedAt: NOW + 1000, full: false, files: ["a", "b", "c", "d", "e"] });
async function suiteWatch(sb, armAt) {
  const a = addWatch({ owner: "lead-a", items: [{ kind: "suite" }] }, { home: sb.home, now: armAt });
  const ctl = suiteEngineFor(sb, { clock: { t: armAt + MIN }, alive: (pid) => pid === 111 || pid === 222 });
  await ctl.engine.tick();
  return { ...ctl, item: () => ctl.engine.get(a.id).items[0] };
}

test("idea-1402: armed mid-run (run started long before arming) the live lock reads running, then its result is done", async () => {
  const sb = sandbox();
  try {
    const paths = suitePaths(sb.tmp);
    const run = FULL(111);
    writeFileSync(paths.lock, JSON.stringify(run));
    const w = await suiteWatch(sb, NOW);
    assert.equal(w.item().phase, "running");
    assert.equal(w.delivered.length, 0);
    w.clock.t = NOW + 20 * MIN; // past the stall clock: a missed run would be not-started
    await w.engine.tick();
    assert.equal(w.item().phase, "running");
    finishSlot(paths, run, { tests: 9, pass: 9, fail: 0, failingFiles: [] });
    w.clock.t = Date.now() + 1000;
    await w.engine.tick();
    assert.match(w.delivered[0].text, /PASS 9\/9/);
  } finally {
    sb.cleanup();
  }
});

test("H1: a full run that finished before arming never matches, bound or not (published, lock still held, or gone)", async () => {
  const sb = sandbox();
  try {
    const paths = suitePaths(sb.tmp);
    const run = FULL(111);
    writeFileSync(paths.lock, JSON.stringify(run));
    finishSlot(paths, run, { tests: 5, pass: 5, fail: 0, failingFiles: [] });
    writeFileSync(paths.lock, JSON.stringify(run)); // the holder is alive but already published
    const w = await suiteWatch(sb, Date.now() + 1000);
    assert.equal(w.delivered.length, 0);
    assert.equal(w.item().phase, "queued");
    rmSync(paths.lock);
    await w.engine.tick();
    assert.equal(w.item().phase, "queued");
    w.clock.t += 16 * MIN;
    await w.engine.tick();
    assert.equal(w.item().reason, "not-started");
  } finally {
    sb.cleanup();
  }
});

test("H1: back-to-back full runs: run #1's old record never fires a watch armed while run #2 holds the slot", async () => {
  const sb = sandbox();
  try {
    const paths = suitePaths(sb.tmp);
    const run1 = FULL(111);
    writeFileSync(paths.lock, JSON.stringify(run1));
    finishSlot(paths, run1, { tests: 5, pass: 4, fail: 1, failingFiles: ["old.test.mjs"] });
    const run2 = FULL(222, { startedAt: Date.now() });
    writeFileSync(paths.lock, JSON.stringify(run2));
    const w = await suiteWatch(sb, Date.now() + 1000);
    assert.equal(w.delivered.length, 0);
    assert.equal(w.item().phase, "running");
    await wait(1100); // run #2 finishes after the watch was armed
    finishSlot(paths, run2, { tests: 9, pass: 9, fail: 0, failingFiles: [] });
    w.clock.t = Date.now() + 5000;
    await w.engine.tick();
    assert.match(w.delivered[0].text, /PASS 9\/9/);
    assert.doesNotMatch(w.delivered[0].text, /old\.test/);
  } finally {
    sb.cleanup();
  }
});

test("H1: a died run followed by a queued full run before the next tick reports the death once; a FAIL then a queued full run reports that FAIL", async () => {
  const sb = sandbox();
  try {
    const paths = suitePaths(sb.tmp);
    recordDied(paths, FULL(333, { startedAt: NOW - MIN }));
    writeFileSync(paths.lock, JSON.stringify(FULL(222, { startedAt: Date.now() })));
    const w = await suiteWatch(sb, NOW - 10 * MIN);
    assert.equal(w.delivered.length, 1);
    assert.match(w.delivered[0].text, /died/);
    w.clock.t += MIN;
    await w.engine.tick();
    assert.equal(w.delivered.length, 1, "the death is reported once");
    rmSync(paths.last);
    const run = FULL(111, { startedAt: NOW - MIN });
    writeFileSync(paths.lock, JSON.stringify(run));
    finishSlot(paths, run, { tests: 5, pass: 4, fail: 1, failingFiles: ["f.test.mjs"] });
    writeFileSync(paths.lock, JSON.stringify(FULL(222, { startedAt: Date.now() })));
    const w2 = await suiteWatch(sb, NOW - 10 * MIN);
    assert.equal(w2.item().state, "fail");
    assert.match(w2.delivered[0].text, /FAIL 4\/5/);
  } finally {
    sb.cleanup();
  }
});

test("M1: a full run tracked since arming that dies with nobody taking the lock reports holder-dead; an untracked dead lock from before arming stays ignored", async () => {
  const sb = sandbox();
  try {
    const paths = suitePaths(sb.tmp);
    const alive = new Set([111]);
    writeFileSync(paths.lock, JSON.stringify(FULL(111)));
    const a = addWatch({ owner: "lead-a", items: [{ kind: "suite" }] }, { home: sb.home, now: NOW });
    const ctl = suiteEngineFor(sb, { clock: { t: NOW + MIN }, alive: (pid) => alive.has(pid) });
    await ctl.engine.tick();
    assert.equal(ctl.engine.get(a.id).items[0].phase, "running");
    alive.delete(111);
    ctl.clock.t += MIN;
    await ctl.engine.tick();
    assert.equal(ctl.engine.get(a.id).items[0].reason, "holder-dead");
    // never tracked: dead before arming
    const b = addWatch({ owner: "lead-b", items: [{ kind: "suite" }] }, { home: sb.home, now: NOW });
    ctl.clock.t += MIN;
    await ctl.engine.tick();
    assert.equal(ctl.engine.get(b.id).items[0].phase, "queued");
  } finally {
    sb.cleanup();
  }
});

test("H2: a primary partial record carries lastFull, and that full result is judged (the legacy folder is never pooled)", async () => {
  const sb = sandbox();
  const legacy = join(sb.dir, "legacy");
  try {
    mkdirSync(legacy, { mode: 0o700 });
    const mine = suitePaths(sb.tmp);
    const old = suitePaths(legacy);
    const a = FULL(50, { startedAt: NOW - 3 * MIN });
    writeFileSync(mine.last, JSON.stringify({ ...a, finishedAt: NOW - 2 * MIN, tests: 3, pass: 3, fail: 0, failingFiles: [] }));
    writeFileSync(old.last, JSON.stringify(FULL(51, { startedAt: NOW - 2 * MIN, finishedAt: NOW - MIN + 5000, tests: 3, pass: 1, fail: 2, failingFiles: ["x.test.mjs"] })));
    const p = PART(52);
    writeFileSync(mine.lock, JSON.stringify(p));
    finishSlot(mine, p, { tests: 5, pass: 5, fail: 0, failingFiles: [] });
    const a1 = addWatch({ owner: "lead-a", items: [{ kind: "suite" }] }, { home: sb.home, now: NOW - 10 * MIN });
    const { engine, delivered } = suiteEngineFor(sb, { clock: { t: Date.now() + 1000 }, legacyTmpdir: legacy });
    await engine.tick();
    assert.equal(engine.get(a1.id).items[0].state, "done");
    assert.match(delivered[0].text, /PASS 3\/3/);
  } finally {
    sb.cleanup();
  }
});

test("H1 (round 3): a legacy mirror reclaimed after the PASS leaves a died record of the same run: the PASS wins", async () => {
  const sb = sandbox();
  const legacy = join(sb.dir, "legacy");
  try {
    mkdirSync(legacy, { mode: 0o700 });
    const mine = suitePaths(sb.tmp);
    const old = suitePaths(legacy);
    const run = FULL(111, { startedAt: NOW - 3 * MIN });
    writeFileSync(mine.last, JSON.stringify({ ...run, finishedAt: NOW - 2 * MIN, tests: 4, pass: 4, fail: 0, failingFiles: [] }));
    recordDied(old, run); // the mirror in the legacy dir is stolen after the run published its PASS
    assert.equal(readLast(old).died, true);
    const arm = NOW - 10 * MIN;
    const a = addWatch({ owner: "lead-a", items: [{ kind: "suite" }] }, { home: sb.home, now: arm });
    const { engine, delivered } = suiteEngineFor(sb, { clock: { t: Date.now() + 1000 }, legacyTmpdir: legacy });
    await engine.tick();
    assert.equal(engine.get(a.id).items[0].state, "done");
    assert.match(delivered[0].text, /PASS 4\/4/);
  } finally {
    sb.cleanup();
  }
});

test("round 4 H1: agent-scoped, recorded FAIL, another agent's full run in primary, older PASS in legacy: stays FAIL", () => {
  const created = NOW - 10 * MIN;
  const item = { kind: "suite", ref: "rn-a", phase: "finished", state: "fail", report: "FAIL 2/3 pass, 1 fail", run: { agentId: "rn-a", pid: 111, startedAt: new Date(NOW - 4 * MIN).toISOString() } };
  const set = { id: "w", createdAt: created, items: [item] };
  const other = FULL(112, { agentId: "rn-other", startedAt: NOW - MIN, finishedAt: NOW - 30000, tests: 5, pass: 5, fail: 0, failingFiles: [] });
  // newerSuite keeps only the primary record; the older legacy PASS is never looked at
  const r = classifyItem(item, set, { now: NOW, startedAt: created, agents: new Map(), reports: new Map(), suite: { result: other, lock: null }, restarts: [], alive: () => false });
  assert.equal(r.state, "fail");
});

test("round 4 H2: an old partial record in primary, an older PASS in the legacy folder: stays waiting", async () => {
  const sb = sandbox();
  const legacy = join(sb.dir, "legacy");
  try {
    mkdirSync(legacy, { mode: 0o700 });
    const mine = suitePaths(sb.tmp);
    const old = suitePaths(legacy);
    writeFileSync(mine.last, JSON.stringify({ ...PART(114), startedAt: NOW - 2 * MIN, finishedAt: NOW - MIN }));
    writeFileSync(old.last, JSON.stringify(FULL(115, { startedAt: NOW - 8 * MIN, finishedAt: NOW - 7 * MIN, tests: 5, pass: 5, fail: 0, failingFiles: [] })));
    const a = addWatch({ owner: "lead-a", items: [{ kind: "suite" }] }, { home: sb.home, now: NOW - 10 * MIN });
    const ctl = suiteEngineFor(sb, { clock: { t: Date.now() + 1000 }, legacyTmpdir: legacy });
    await ctl.engine.tick();
    assert.equal(ctl.engine.get(a.id).items[0].state, "waiting");
    assert.equal(ctl.delivered.length, 0);
  } finally {
    sb.cleanup();
  }
});

test("M1 (round 3): armed against an already-dead holder, then reclaimed: tracks the replacement run, not the old death", async () => {
  const sb = sandbox();
  try {
    const paths = suitePaths(sb.tmp);
    const dead = FULL(333, { startedAt: NOW - MIN });
    writeFileSync(paths.lock, JSON.stringify(dead));
    const a = addWatch({ owner: "lead-a", items: [{ kind: "suite" }] }, { home: sb.home, now: NOW });
    const ctl = suiteEngineFor(sb, { clock: { t: NOW + MIN }, alive: (pid) => pid === 222 });
    await ctl.engine.tick();
    assert.equal(ctl.engine.get(a.id).items[0].phase, "queued", "a holder dead before arming is not tracked");
    recordDied(paths, dead);
    writeFileSync(paths.lock, JSON.stringify(FULL(222, { startedAt: NOW + 30000 })));
    ctl.clock.t += MIN;
    await ctl.engine.tick();
    const item = ctl.engine.get(a.id).items[0];
    assert.equal(item.phase, "running");
    assert.equal(item.state, "waiting");
    assert.equal(ctl.delivered.length, 0);
  } finally {
    sb.cleanup();
  }
});

test("H3: full then partial then partial keeps the full result; one write, an I/O error on it leaves the previous file whole", async () => {
  const sb = sandbox();
  try {
    const paths = suitePaths(sb.tmp);
    const f = FULL(111);
    writeFileSync(paths.lock, JSON.stringify(f));
    finishSlot(paths, f, { tests: 3, pass: 3, fail: 0, failingFiles: [] });
    const full = readLast(paths);
    assert.equal(full.lastFull, undefined, "a full record carries nothing extra");
    for (const pid of [61, 62]) {
      const p = PART(pid);
      writeFileSync(paths.lock, JSON.stringify(p));
      finishSlot(paths, p, { tests: 5, pass: 5, fail: 0, failingFiles: [] });
    }
    const last = readLast(paths);
    assert.equal(last.full, false);
    assert.deepEqual(last.lastFull, full, "the full record is carried, not nested");
    assert.equal(last.lastFull.lastFull, undefined);
    // I/O error on the one write (dir not writable): the previous last.json is untouched and no .tmp stays.
    const before = readFileSync(paths.last, "utf8");
    const p = PART(63);
    writeFileSync(paths.lock, JSON.stringify(p));
    chmodSync(sb.tmp, 0o500);
    try {
      assert.throws(() => finishSlot(paths, p, { tests: 1, pass: 1, fail: 0, failingFiles: [] }));
    } finally {
      chmodSync(sb.tmp, 0o700);
    }
    assert.equal(readFileSync(paths.last, "utf8"), before);
    assert.deepEqual(readdirSync(sb.tmp).filter((n) => n.endsWith(".tmp")), []);
    // the reader: armed before the full run finished, the carried full PASS is still read
    const w = await suiteWatch(sb, NOW - 10 * MIN);
    assert.match(w.delivered[0].text, /PASS 3\/3/);
  } finally {
    sb.cleanup();
  }
});

test("H3: a dead full run, then a partial run: the died record is carried; an unreadable previous file adds no lastFull; no lastFull = base behaviour", async () => {
  const sb = sandbox();
  try {
    const paths = suitePaths(sb.tmp);
    const old = FULL(50);
    writeFileSync(paths.lock, JSON.stringify(old));
    finishSlot(paths, old, { tests: 5, pass: 5, fail: 0, failingFiles: [] });
    const dead = FULL(333, { startedAt: NOW - MIN });
    recordDied(paths, dead); // dies after the older PASS
    const p = PART(70);
    writeFileSync(paths.lock, JSON.stringify(p));
    finishSlot(paths, p, { tests: 5, pass: 5, fail: 0, failingFiles: [] });
    const last = readLast(paths);
    assert.equal(last.lastFull.died, true);
    assert.equal(last.lastFull.lastFull, undefined);
    const w = await suiteWatch(sb, NOW - 10 * MIN);
    assert.match(w.delivered[0].text, /died/);
    assert.doesNotMatch(w.delivered[0].text, /PASS/);
    // unreadable previous file: no lastFull
    writeFileSync(paths.last, "{not json");
    const p2 = PART(71);
    writeFileSync(paths.lock, JSON.stringify(p2));
    finishSlot(paths, p2, { tests: 1, pass: 1, fail: 0, failingFiles: [] });
    assert.equal(readLast(paths).lastFull, undefined);
    // an older script copy's partial record (no lastFull) is ignored: the watch stays queued
    writeFileSync(paths.last, JSON.stringify({ ...PART(72), finishedAt: Date.now(), tests: 5, pass: 5, fail: 0 }));
    const w2 = await suiteWatch(sb, NOW - 10 * MIN);
    assert.equal(w2.delivered.length, 0);
    assert.equal(w2.item().phase, "queued");
  } finally {
    sb.cleanup();
  }
});

test("restart item: restart-<ts>.json ok:true = done, ok:false = stall, none after stallMin = stall; dry runs and older records ignored", async () => {
  const sb = sandbox();
  try {
    writeFileSync(join(sb.home, "restart-old.json"), JSON.stringify({ startedAt: iso(T0 - 5 * MIN), finishedAt: iso(T0 - 4 * MIN), ok: true, cutAgents: [] }));
    const a = addWatch({ owner: "lead-1", items: [{ kind: "restart" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = suiteEngineFor(sb);
    await engine.tick();
    assert.equal(delivered.length, 0, "a record from before registration is not ours");
    writeFileSync(join(sb.home, "restart-dry.json"), JSON.stringify({ startedAt: iso(T0 + 1), finishedAt: iso(T0 + 2), dryRun: true, ok: true }));
    await engine.tick();
    assert.equal(delivered.length, 0, "a dry run is not a restart");
    writeFileSync(join(sb.home, "restart-2026-11-10T12-01-00-000Z.json"), JSON.stringify({ startedAt: iso(T0 + MIN), finishedAt: iso(T0 + 2 * MIN), ok: false, cutAgents: ["rn-1"], errors: [{ step: "runner", message: "port busy" }] }));
    clock.t = T0 + 3 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /restart stalled \(restart-failed\)/);
    assert.match(delivered[0].text, /port busy/);
    writeFileSync(join(sb.home, "restart-2026-11-10T12-04-00-000Z.json"), JSON.stringify({ startedAt: iso(T0 + 4 * MIN), finishedAt: iso(T0 + 5 * MIN), ok: true, cutAgents: ["rn-1", "rn-2"], resumedAgents: ["rn-1"] }));
    clock.t = T0 + 6 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 2);
    assert.match(delivered[1].text, /restart: done — restart ok: cut 2, resumed 1/);
    assert.ok(engine.get(a.id).firedAt);

    const b = addWatch({ owner: "lead-2", stallMin: 5, items: [{ kind: "restart" }] }, { home: sb.home, now: clock.t });
    clock.t += 6 * MIN;
    await engine.tick();
    const bp = delivered.filter((d) => d.setId === b.id);
    assert.equal(bp.length, 1);
    assert.match(bp[0].text, /stalled \(no-result\)/);
  } finally {
    sb.cleanup();
  }
});

// idea-996: the stall clock of a restart item starts at the request's window, not when the watch was armed.
test("restart item: a request queued for a future window is not stalled before the window; a past window that never ran stalls after window + stall", async () => {
  const sb = sandbox();
  try {
    const win = T0 + 6 * 60 * MIN;
    writeFileSync(join(sb.home, "restart-request.json"), JSON.stringify({ current: { id: "rr-7560", tip: "abc", state: "queued", windowAt: iso(win) }, history: [] }));
    const w = addWatch({ owner: "lead-1", stallMin: 15, items: [{ kind: "restart", ref: "rr-7560" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = engineFor(sb);
    clock.t = T0 + 60 * MIN; // armed long ago, window still ahead: the old clock would have stalled it
    await engine.tick();
    clock.t = win - MIN;
    await engine.tick();
    assert.equal(delivered.length, 0, "not stalled before the window");
    clock.t = win + 10 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 0, "not stalled inside window + stallMin");
    clock.t = win + 16 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /stalled \(no-result\)/);
    assert.equal(delivered[0].setId, w.id);
  } finally {
    sb.cleanup();
  }
});

test("restart item (idea-996): no-ref watch follows the open request; draining waits for its deadline, urgent promotion ignores the stale window; done/aborted and other ids are ignored", async () => {
  const run = async (reqDoc, ref, probes) => {
    const sb = sandbox();
    try {
      writeFileSync(join(sb.home, "restart-request.json"), JSON.stringify(reqDoc));
      addWatch({ owner: "lead-1", stallMin: 15, items: [{ kind: "restart", ...(ref ? { ref } : {}) }] }, { home: sb.home, now: T0 });
      const { engine, delivered, clock } = engineFor(sb);
      const out = [];
      for (const at of probes) { clock.t = at; await engine.tick(); out.push(delivered.length); }
      return out;
    } finally { sb.cleanup(); }
  };
  const win = T0 + 6 * 60 * MIN;
  // no ref, queued future window: quiet until window + 15
  assert.deepEqual(await run({ current: { id: "rr-1", state: "queued", windowAt: iso(win) }, history: [] }, "", [T0 + MIN, T0 + 60 * MIN, win + 10 * MIN, win + 16 * MIN]), [0, 0, 0, 1]);
  // draining: window long past, deadline ahead
  assert.deepEqual(await run({ current: { id: "rr-1", state: "draining", windowAt: iso(T0 + 10 * MIN), deadline: iso(T0 + 120 * MIN) }, history: [] }, "", [T0 + MIN, T0 + 100 * MIN, T0 + 130 * MIN, T0 + 136 * MIN]), [0, 0, 0, 1]);
  // urgent-promoted: state requested, old future windowAt, near deadline -> clock follows the deadline
  assert.deepEqual(await run({ current: { id: "rr-1", state: "requested", windowAt: iso(win), deadline: iso(T0 + 30 * MIN) }, history: [] }, "", [T0 + MIN, T0 + 40 * MIN, T0 + 46 * MIN]), [0, 0, 1]);
  // a done request is ignored (armed-time clock), as is a different id (rr-1 vs rr-10)
  assert.deepEqual(await run({ current: { id: "rr-1", state: "done", windowAt: iso(win) }, history: [] }, "", [T0 + 16 * MIN]), [1]);
  assert.deepEqual(await run({ current: { id: "rr-10", state: "queued", windowAt: iso(win) }, history: [] }, "rr-1", [T0 + 16 * MIN]), [1]);
});

// idea-398 fix round (Hub13): the 11-20 02:54 silent old-code restart. A restart fired by a request whose sync was
// skipped pings with the runtime NOT updated note; a request fired long before, or one that synced, adds nothing.
test("restart item: a restart fired after a skipped sync pings 'runtime NOT updated: still <sha>, N behind <tip>, reason <why>'", async () => {
  const sb = sandbox();
  try {
    const note = "runtime NOT updated: still 1111111, 3 behind abc1234def, reason skipped: working tree not clean (server/a.mjs)";
    const reqs = (cur) => JSON.stringify({
      current: { id: "rr-new", tip: "abc1234def", state: "firing", firedAt: iso(T0 + MIN), sync: { ok: false, at: iso(T0 + MIN), reason: "skipped: x", note }, ...cur },
      history: [
        { id: "rr-old", tip: "0000000aaa", state: "done", firedAt: iso(T0 - 5 * 60 * MIN), sync: { ok: false, note: "runtime NOT updated: still OLDOLD" } },
        { id: "rr-ok", tip: "2222222bbb", state: "done", firedAt: iso(T0 - 30 * MIN), sync: { ok: true, commit: "2222222bbb" } },
      ],
    });
    writeFileSync(join(sb.home, "restart-request.json"), reqs());
    addWatch({ owner: "lead-1", items: [{ kind: "restart" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = engineFor(sb);
    writeFileSync(join(sb.home, "restart-2026-11-10T12-02-00-000Z.json"), JSON.stringify({ startedAt: iso(T0 + 2 * MIN), finishedAt: iso(T0 + 3 * MIN), ok: true, cutAgents: ["rn-1"], resumedAgents: ["rn-1"] }));
    // H1c: the watch reads an ok:true record as done only once its request confirmed it (marked done).
    writeFileSync(join(sb.home, "restart-request.json"), reqs({ state: "done", result: { file: "/h/restart-2026-11-10T12-02-00-000Z.json", ok: true } }));
    clock.t = T0 + 4 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /restart: done — restart ok: cut 1, resumed 1/);
    assert.ok(delivered[0].text.includes(note), delivered[0].text);
    assert.ok(!delivered[0].text.includes("OLDOLD"), "a request fired hours before is not this restart's");

    const sb2 = sandbox();
    try {
      // A later request that synced supersedes an earlier skipped one: this restart runs the synced runtime.
      writeFileSync(join(sb2.home, "restart-request.json"), JSON.stringify({
        current: { id: "rr-ok", tip: "x", state: "done", firedAt: iso(T0 + MIN), sync: { ok: true } },
        history: [{ id: "rr-skip", tip: "y", state: "done", firedAt: iso(T0 - 10 * MIN), sync: { ok: false, note: "runtime NOT updated: still SKIPPED" } }],
      }));
      addWatch({ owner: "lead-1", items: [{ kind: "restart" }] }, { home: sb2.home, now: T0 });
      const e2 = engineFor(sb2);
      writeFileSync(join(sb2.home, "restart-2026-11-10T12-02-00-000Z.json"), JSON.stringify({ startedAt: iso(T0 + 2 * MIN), finishedAt: iso(T0 + 3 * MIN), ok: true, cutAgents: [] }));
      e2.clock.t = T0 + 4 * MIN;
      await e2.engine.tick();
      assert.equal(e2.delivered.length, 1);
      assert.ok(!e2.delivered[0].text.includes("NOT updated"), e2.delivered[0].text);
    } finally {
      sb2.cleanup();
    }
  } finally {
    sb.cleanup();
  }
});

test("a cancelled set never fires and drops its unsent pings", async () => {
  const sb = sandbox();
  try {
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }, { kind: "agent", ref: "w-2" }] }, { home: sb.home, now: T0 });
    const { engine, delivered } = engineFor(sb, { deliver: () => {} });
    engine.onRunnerEvent(agentEv("w-1", "error"));
    engine.onRunnerEvent(agentEv("w-2", "running"));
    await engine.tick(); // stall ping fired (not delivered by this no-op deliver)
    assert.equal(engine.get(id).pings.length, 1);
    cancelWatch(id, "lead-1", { home: sb.home });
    const b = engineFor(sb);
    b.engine.onRunnerEvent(agentEv("w-2", "idle"));
    b.engine.onLogEntry("vibesquad", doneEntry("w-2", T0 + 1000));
    assert.deepEqual(b.engine.onLogEntry("vibesquad", doneEntry("w-2", T0 + 1001)), [], "a cancelled set takes nothing");
    await b.engine.tick();
    assert.equal(b.delivered.length, 0);
    assert.equal(delivered.length, 0);
  } finally {
    sb.cleanup();
  }
});

test("idea-219: a set that fired, whose ping is still queued (unsent), can be cancelled: the ping is never delivered", async () => {
  const sb = sandbox();
  try {
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: T0 });
    const { engine, delivered } = engineFor(sb, { attempt: false, deliver: () => {} }); // owner busy: ping queued, not attempted
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    engine.onLogEntry("vibesquad", doneEntry("w-1", T0 + 1000));
    await engine.tick();
    const fired = engine.get(id);
    assert.ok(fired.firedAt && fired.pings.length === 1 && !fired.pings[0].attemptedAt, "fired, ping pending");
    const key = `${id}#${fired.pings[0].key}`;
    assert.equal(engine.isCancelled(key), false);
    assert.deepEqual(cancelWatch(id, "lead-1", { home: sb.home, now: T0 + 5 }), { ok: true, id }, "cancel accepted while the ping is unsent");
    assert.equal(engine.isCancelled(key), true, "delivery recheck sees the cancel");
    const b = engineFor(sb);
    await b.engine.tick();
    assert.equal(b.delivered.length, 0, "no delivery after cancel, also after a restart");
    assert.equal(listWatches({ owner: "lead-1", all: true }, { home: sb.home })[0].status, "cancelled");
    assert.equal(delivered.length, 0);
    // Once the ping was attempted (sent), cancel is too late.
    const { id: id2 } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-2" }] }, { home: sb.home, now: T0 });
    const c = engineFor(sb);
    c.engine.onRunnerEvent(agentEv("w-2", "idle"));
    c.engine.onLogEntry("vibesquad", doneEntry("w-2", T0 + 1000));
    await c.engine.tick();
    assert.equal(c.delivered.length, 1);
    assert.equal(cancelWatch(id2, "lead-1", { home: sb.home }).ok, false);
  } finally {
    sb.cleanup();
  }
});

test("startup backfill: a report filed while the server was down still completes the set", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: T0 });
    mkdirSync(join(sb.home, "teams", "vibesquad"), { recursive: true });
    appendFileSync(join(sb.home, "teams", "vibesquad", "log.jsonl"), JSON.stringify(doneEntry("w-1", T0 + 1000, "PASS: while down")) + "\n");
    const { engine, delivered } = engineFor(sb);
    engine.onRunnerEvent({ kind: "roster", agents: [{ id: "w-1", status: "idle" }] });
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /while down/);
  } finally {
    sb.cleanup();
  }
});

// ---------------------------------------------------------------------------
// W4: digest merge (docs/PLAN_COMPLETION_DIGEST_RELAY.md block W4)
// ---------------------------------------------------------------------------

const longReport = (ref) => `${ref} PASS: shipped with ${"detail ".repeat(45)} commit deadbeefcafe1`.trim(); // ~ 330 chars each

test("a short ping is sent raw and never spawns a merge worker", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: T0 });
    const spawns = [];
    const { engine, delivered, clock } = engineFor(sb, {
      spawnDigest: (d) => {
        spawns.push(d);
        return true;
      },
    });
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    engine.onLogEntry("vibesquad", doneEntry("w-1", T0 + 1000, "PASS: w1 shipped"));
    clock.t = T0 + 2000;
    await engine.tick();
    assert.equal(delivered.length, 1, "the raw text is delivered");
    assert.equal(spawns.length, 0, "no Flash spawn for a short set");
    assert.match(delivered[0].text, /complete: all 1 item done/);
    assert.ok(delivered[0].text.length <= DIGEST_MERGE_MAX);
  } finally {
    sb.cleanup();
  }
});

test("a long completion ping spawns exactly one merge worker (attempted before the spawn) and is not sent raw", async () => {
  const sb = sandbox();
  try {
    const refs = ["w-1", "w-2", "w-3", "w-4", "w-5", "w-6"];
    const { id } = addWatch({ owner: "lead-1", items: refs.map((ref) => ({ kind: "agent", ref })) }, { home: sb.home, now: T0 });
    const spawns = [];
    const { engine, delivered, clock } = engineFor(sb, {
      spawnDigest: (d) => {
        spawns.push(d);
        // One-ping guarantee: attemptedAt is persisted BEFORE the spawn runs.
        assert.ok(engine.get(id).pings[0].attemptedAt, "attemptedAt persisted before the spawn");
        return true;
      },
    });
    for (const ref of refs) {
      engine.onRunnerEvent(agentEv(ref, "idle"));
      engine.onLogEntry("vibesquad", doneEntry(ref, T0 + 1000, longReport(ref)));
    }
    clock.t = T0 + 2000;
    await engine.tick();
    const ping = engine.get(id).pings[0];
    assert.ok(ping.text.length > DIGEST_MERGE_MAX, `the set's text is over ${DIGEST_MERGE_MAX} chars (got ${ping.text.length})`);
    assert.equal(spawns.length, 1, "exactly one merge worker for a long set");
    assert.equal(delivered.length, 0, "the raw text is not also sent");
    assert.ok(ping.attemptedAt, "attemptedAt persisted");
    // Later ticks never re-spawn.
    clock.t += 5 * MIN;
    await engine.tick();
    assert.equal(spawns.length, 1);
  } finally {
    sb.cleanup();
  }
});

test("a failed merge spawn falls back to the raw text, truncated with a size note", async () => {
  const sb = sandbox();
  try {
    const refs = ["w-1", "w-2", "w-3", "w-4", "w-5", "w-6"];
    const { id } = addWatch({ owner: "lead-1", items: refs.map((ref) => ({ kind: "agent", ref })) }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = engineFor(sb, { spawnDigest: () => false });
    for (const ref of refs) {
      engine.onRunnerEvent(agentEv(ref, "idle"));
      engine.onLogEntry("vibesquad", doneEntry(ref, T0 + 1000, longReport(ref)));
    }
    clock.t = T0 + 2000;
    await engine.tick();
    const ping = engine.get(id).pings[0];
    assert.ok(ping.text.length > DIGEST_MERGE_MAX);
    assert.equal(delivered.length, 1, "fallback delivered exactly once");
    assert.ok(ping.attemptedAt, "attemptedAt persisted (never re-offered)");
    // idea-883: the code-read verdict block leads the fallback, then the raw text's prefix.
    assert.match(delivered[0].text, /^Verdicts \(read in code[^\n]*\n- agent w-1: NO VERDICT\n/, "verdict block leads the fallback");
    assert.equal(delivered[0].text.includes(`\n${ping.text.slice(0, DIGEST_MERGE_MAX)}`), true, "fallback carries the raw text's prefix");
    assert.match(delivered[0].text, /\(\+\d+ chars, see vs log\)$/, "fallback names the dropped char count");
    // Never sent twice: another tick does not re-offer (attempted) or re-spawn.
    clock.t += 5 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 1);
  } finally {
    sb.cleanup();
  }
});

test("a set spawns at most one Flash worker across multiple over-long pings (stall, then done)", async () => {
  const sb = sandbox();
  try {
    const refs = ["w-1", "w-2", "w-3", "w-4", "w-5", "w-6", "w-7", "w-8"];
    const { id } = addWatch({ owner: "lead-1", items: refs.map((ref) => ({ kind: "agent", ref })) }, { home: sb.home, now: T0 });
    const spawns = [];
    const { engine, delivered, clock } = engineFor(sb, {
      spawnDigest: (d) => {
        spawns.push(d);
        return true;
      },
    });
    // w-1..w-6 finish with long reports so any ping's text exceeds the threshold.
    for (const ref of refs.slice(0, 6)) {
      engine.onRunnerEvent(agentEv(ref, "idle"));
      engine.onLogEntry("vibesquad", doneEntry(ref, T0 + 1000, longReport(ref)));
    }
    // w-7 stalls -> a >1500 stall ping (the set's first over-long ping).
    engine.onRunnerEvent(agentEv("w-7", "error"));
    clock.t = T0 + 2000;
    await engine.tick();
    assert.equal(spawns.length, 1, "the stall ping spawned the set's one Flash worker");
    assert.equal(delivered.length, 0, "the stall ping was merged, not sent raw");
    assert.ok(engine.get(id).pings[0].text.length > DIGEST_MERGE_MAX, "stall ping over threshold");
    // w-8 finishes -> a >1500 completion ping; the set already used its one Flash worker.
    engine.onRunnerEvent(agentEv("w-8", "idle"));
    engine.onLogEntry("vibesquad", doneEntry("w-8", clock.t + 1, longReport("w-8")));
    clock.t += 1000;
    await engine.tick();
    assert.equal(spawns.length, 1, "no second Flash worker for the completion ping");
    assert.equal(delivered.length, 1, "the completion ping fell back to the truncated raw text");
    assert.match(delivered[0].text, /\(\+\d+ chars, see vs log\)$/, "fallback names the dropped char count");
  } finally {
    sb.cleanup();
  }
});

// ---------------------------------------------------------------------------
// idea-160 R3
// ---------------------------------------------------------------------------

test("escalation (R3 H): every item stalled, no sibling done: after the last step the set closes with its one ping", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", team: "t", lane: "l", items: [{ kind: "agent", ref: "w-a" }, { kind: "agent", ref: "w-b" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = escEngine(sb);
    engine.onRunnerEvent(agentEv("w-a", "idle"));
    engine.onRunnerEvent(agentEv("w-b", "idle"));
    await engine.tick();
    clock.t = T0 + 16 * MIN;
    await engine.tick();
    clock.t += 25 * MIN;
    await engine.tick();
    clock.t += 25 * MIN;
    await engine.tick();
    assert.equal(engine.list()[0].firedAt, undefined, "esc2 just fired");
    clock.t += 1 * MIN;
    await engine.tick();
    assert.ok(engine.list()[0].firedAt, "closed after the last step");
    const done = delivered.filter((d) => d.pingKey === "done");
    assert.equal(done.length, 1);
    assert.match(done[0].text, /still stalled/);
    const n = delivered.length;
    clock.t += 300 * MIN;
    await engine.tick();
    assert.equal(delivered.length, n, "nothing after the close");
  } finally {
    sb.cleanup();
  }
});

test("escalation (R3 H): siblings finished BEFORE the stall ping; the idle one escalates, then the set closes once", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", team: "t", lane: "l", items: [{ kind: "agent", ref: "w-idle" }, { kind: "agent", ref: "w-ok" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = escEngine(sb);
    engine.onRunnerEvent(agentEv("w-idle", "idle"));
    engine.onRunnerEvent(agentEv("w-ok", "idle"));
    await engine.tick();
    clock.t = T0 + 10 * MIN;
    engine.onLogEntry("t", doneEntry("w-ok", clock.t));
    await engine.tick();
    clock.t = T0 + 16 * MIN;
    await engine.tick(); // stall ping (w-idle)
    clock.t += 25 * MIN;
    await engine.tick();
    clock.t += 25 * MIN;
    await engine.tick();
    clock.t += 1 * MIN;
    await engine.tick();
    assert.ok(engine.list()[0].firedAt);
    assert.equal(delivered.filter((d) => d.pingKey === "done").length, 1);
    assert.deepEqual(delivered.map((d) => d.target).filter(Boolean), ["owner", "overlord"]);
  } finally {
    sb.cleanup();
  }
});

test("escalation (R3 M): a real turn after the nudge's clears nudgeTurnAt (persisted), so a restart does not revive the episode", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-m" }] }, { home: sb.home, now: T0 });
    const clock = { t: T0 };
    const a = escEngine(sb, { clock });
    a.engine.onRunnerEvent(agentEv("w-m", "idle"));
    await a.engine.tick();
    clock.t = T0 + 16 * MIN;
    await a.engine.tick();
    clock.t += 25 * MIN;
    await a.engine.tick(); // esc1 + nudge
    clock.t += 10_000;
    a.engine.onRunnerEvent(agentEv("w-m", "running"));
    a.engine.onRunnerEvent({ kind: "turn_started", agentId: "w-m" }); // the nudge's turn
    await a.engine.tick();
    assert.ok(a.engine.list()[0].items[0].nudgeTurnAt, "recorded");
    clock.t += 2 * MIN;
    a.engine.onRunnerEvent(agentEv("w-m", "idle"));
    await a.engine.tick();
    clock.t += 10 * MIN;
    a.engine.onRunnerEvent(agentEv("w-m", "running"));
    a.engine.onRunnerEvent({ kind: "turn_started", agentId: "w-m" }); // a real turn
    await a.engine.tick();
    assert.equal(a.engine.list()[0].items[0].nudgeTurnAt, undefined, "cleared and persisted");
    clock.t += 2 * MIN;
    a.engine.onRunnerEvent(agentEv("w-m", "idle"));
    await a.engine.tick();
    // restart: the new engine has no turn time in memory
    const b = escEngine(sb, { clock });
    b.engine.onRunnerEvent(agentEv("w-m", "idle"));
    clock.t += 90 * MIN;
    await b.engine.tick();
    await b.engine.tick();
    assert.equal(b.delivered.filter((d) => d.target === "overlord").length, 0, "no Overlord ping from the ended episode");
  } finally {
    sb.cleanup();
  }
});

test("reownWatches (idea-418): moves armed and fired-but-unsent sets to the successor, leaves history and other owners alone", () => {
  const sb = sandbox();
  try {
    const opts = { home: sb.home, now: T0 };
    const armed = addWatch({ owner: "old", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, opts).id;
    const pending = addWatch({ owner: "old", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-2" }] }, opts).id;
    const sent = addWatch({ owner: "old", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-3" }] }, opts).id;
    const cancelled = addWatch({ owner: "old", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-4" }] }, opts).id;
    const other = addWatch({ owner: "someone", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-5" }] }, opts).id;
    cancelWatch(cancelled, "old", opts);
    // Hand-fire two sets: one whose ping is still queued (no attemptedAt), one already sent.
    const file = watchesPath({ home: sb.home });
    const doc = JSON.parse(readFileSync(file, "utf8"));
    for (const s of doc.sets) {
      if (s.id === pending) Object.assign(s, { firedAt: iso(T0), pings: [{ key: "done", at: iso(T0), text: "x" }] });
      if (s.id === sent) Object.assign(s, { firedAt: iso(T0), pings: [{ key: "done", at: iso(T0), text: "x", attemptedAt: iso(T0) }] });
    }
    writeFileSync(file, JSON.stringify(doc));

    const res = reownWatches({ from: "old", to: "new", reason: "handoff trigger=self" }, { home: sb.home, now: T0 + MIN });
    assert.deepEqual([...res.reowned].sort(), [armed, pending].sort());
    const all = new Map(listWatches({ all: true }, { home: sb.home }).map((s) => [s.id, s]));
    assert.equal(all.get(armed).owner, "new");
    assert.equal(all.get(pending).owner, "new");
    assert.deepEqual(all.get(armed).reowned, [{ from: "old", at: iso(T0 + MIN), reason: "handoff trigger=self" }]);
    assert.equal(all.get(sent).owner, "old", "a fully sent set is history");
    assert.equal(all.get(cancelled).owner, "old", "a cancelled set is history");
    assert.equal(all.get(other).owner, "someone");
    // Idempotent: a repeat moves nothing; the successor may now cancel what it owns (idea-219: even the queued ping).
    assert.deepEqual(reownWatches({ from: "old", to: "new" }, { home: sb.home }).reowned, []);
    assert.equal(cancelWatch(pending, "new", { home: sb.home, allow: (s) => s.owner === "new" }).ok, true);
    assert.equal(cancelWatch(armed, "new", { home: sb.home, allow: (s) => s.owner === "new" }).ok, true);
    // `ids` limits the move; from === to is a no-op; a blank side throws.
    const a2 = addWatch({ owner: "new", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-6" }] }, opts).id;
    const b2 = addWatch({ owner: "new", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-7" }] }, opts).id;
    assert.deepEqual(reownWatches({ from: "new", to: "newer", ids: [b2] }, { home: sb.home }).reowned, [b2]);
    assert.deepEqual(listWatches({ owner: "new" }, { home: sb.home }).map((s) => s.id), [a2]);
    assert.deepEqual(reownWatches({ from: "new", to: "new" }, { home: sb.home }).reowned, []);
    assert.throws(() => reownWatches({ from: "", to: "x" }, { home: sb.home }), /from and to are required/);
  } finally {
    sb.cleanup();
  }
});

test("reownWatchesAsync (idea-418): concurrent re-owns under the file lock move each set exactly once", async () => {
  const sb = sandbox();
  try {
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push(addWatch({ owner: "old", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: `w-${i}` }] }, { home: sb.home, now: T0 }).id);
    const results = await Promise.all([
      reownWatchesAsync({ from: "old", to: "new" }, { home: sb.home }),
      reownWatchesAsync({ from: "old", to: "new" }, { home: sb.home }),
      reownWatchesAsync({ from: "old", to: "new" }, { home: sb.home }),
    ]);
    const moved = results.flatMap((r) => r.reowned);
    assert.deepEqual([...moved].sort(), [...ids].sort(), "every set moved once, by exactly one writer");
    for (const s of listWatches({}, { home: sb.home })) {
      assert.equal(s.owner, "new");
      assert.equal(s.reowned.length, 1);
    }
  } finally {
    sb.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Plugin integration: the wake path (agent-duties.ts Hook 3 / 3b)
// ---------------------------------------------------------------------------

const TEAMS_DOC = {
  teams: [
    {
      id: "vibesquad",
      name: "VibeSquad",
      lanes: [
        { id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] },
        { id: "feat-alpha", name: "Feat Alpha", code: "Fea", paths: ["VibeSquad"] },
      ],
      paths: ["VibeSquad"],
    },
    { id: "efi", name: "EFI", lanes: [{ id: "efi", name: "EFI", hub: true, paths: ["EFI"] }, { id: "main-game", name: "Main", paths: ["EFI"] }], paths: ["EFI"] },
    { id: "nf", name: "NF", lanes: [{ id: "nf", name: "NF", paths: ["NF"] }, { id: "ln", name: "LN", paths: ["NF"] }], paths: ["NF"] },
  ],
};
const CWD = "/projects/VibeSquad";
const mk = (id, role, lane = "vibesquad", extra = {}) => ({ id, title: id, cwd: CWD, status: "idle", provider: "claude", labels: { team: "vibesquad", lane, role, ...extra } });

async function pluginHarness(sb, agents, extra = {}) {
  const { createPlugin } = await import("../server/hooks/agent-duties.ts");
  const sent = [];
  const listeners = new Map();
  const server = {
    before: () => () => {},
    on: (ev, fn) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
      return () => {};
    },
  };
  const stop = createPlugin({
    startWatcher: false,
    briefRoot: sb.dir,
    debounceMs: 20,
    retryBaseMs: 10,
    leadWakeCooldownMs: 40,
    firstPromptRedeliverMs: 60_000,
    setLabels: async () => {},
    archiveAgent: async () => {},
    watchSets: { home: sb.home, tmpdir: sb.tmp, retryMs: 0, ...(extra.watchSets ?? {}) },
    ...(extra.deps ?? {}),
  })(server);
  const paseo = {
    agents: {
      ref: (id) => ({
        refresh: async () => {
          extra.onRefresh?.(id);
          return agents.has(id) ? { agent: agents.get(id) } : null;
        },
        send: async (text, opts) => void sent.push({ to: id, text, serverPing: opts?.serverPing }),
        archive: async () => {},
        detach: async () => {},
        timeline: { refetch: async () => ({ entries: extra.timelineFor?.(id) ?? [] }) },
      }),
      list: async () => ({ entries: [...agents.values()].map((agent) => ({ agent })) }),
      create: extra.create,
    },
  };
  stop.setPaseo(paseo);
  const emit = async (ev, payload) => {
    for (const fn of listeners.get(ev) ?? []) await fn(payload, { paseo });
  };
  return { stop, sent, watch: stop.watchSets, scanLogs: stop.scanLogs, emit };
}

function withPluginEnv(fn) {
  return async () => {
    const sb = sandbox();
    const teamsFile = join(sb.home, "teams.json");
    writeFileSync(teamsFile, JSON.stringify(TEAMS_DOC), "utf8");
    const prev = { VIBESQUAD_HOME: process.env.VIBESQUAD_HOME, VIBESQUAD_TEAMS_FILE: process.env.VIBESQUAD_TEAMS_FILE };
    process.env.VIBESQUAD_HOME = sb.home;
    process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
    try {
      await fn(sb);
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      sb.cleanup();
    }
  };
}

function writeLog(sb, entries) {
  mkdirSync(join(sb.home, "teams", "vibesquad"), { recursive: true });
  appendFileSync(join(sb.home, "teams", "vibesquad", "log.jsonl"), entries.map((e) => JSON.stringify(e) + "\n").join(""));
}

test(
  "plugin: watched workers' done entries produce no normal wake to the owner, the owner gets exactly one watch ping, an unwatched done still wakes",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-1", mk("lead-1", "lead")],
      ["w-1", mk("w-1", "worker")],
      ["w-2", mk("w-2", "worker")],
      ["w-3", mk("w-3", "worker")],
      ["dg-2", mk("dg-2", "worker", "vibesquad", { digestFor: "w-2" })],
    ]);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }, { kind: "agent", ref: "w-2" }] }, { home: sb.home, now: now - 1000 });
    const h = await pluginHarness(sb, agents);
    try {
      writeLog(sb, [
        { ts: iso(now), agent: "w-1", lane: "vibesquad", type: "done", text: "PASS: w1 shipped", refs: [] },
        { ts: iso(now + 1), agent: "dg-2", lane: "vibesquad", type: "done", text: "PASS: w2 verified", refs: ["w-2"] },
        { ts: iso(now + 2), agent: "w-3", lane: "vibesquad", type: "done", text: "PASS: w3 unwatched", refs: [] },
      ]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250); // debounce (20) + cooldown (40) + rechecks
      await h.watch.tick();
      const toLead = h.sent.filter((s) => s.to === "lead-1");
      const pings = toLead.filter((s) => s.text.includes(`Watch ${id}`));
      assert.equal(pings.length, 1, JSON.stringify(toLead));
      assert.match(pings[0].text, /complete: all 2 items done/);
      assert.equal(pings[0].serverPing, true);
      const normal = toLead.filter((s) => s.text.startsWith("New team log event"));
      assert.equal(normal.length, 1, JSON.stringify(toLead));
      assert.match(normal[0].text, /\[done\] PASS: w3 unwatched\. Run/, "only the unwatched entry, no (+N more)");
      assert.equal(toLead.length, 2);
      const ping = h.watch.get(id).pings[0];
      assert.ok(ping.attemptedAt && ping.deliveredAt);
      assert.equal(ping.to, "lead-1");
    } finally {
      h.stop();
    }
  }),
);

test(
  "plugin: a retired owner's ping goes to the lane's live lead (successor), and the watched done does not also wake the successor",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-old", mk("lead-old", "former-lead")],
      ["lead-new", mk("lead-new", "lead")],
      ["w-1", mk("w-1", "worker")],
    ]);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-old", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: now - 1000 });
    const h = await pluginHarness(sb, agents);
    try {
      writeLog(sb, [{ ts: iso(now), agent: "w-1", lane: "vibesquad", type: "done", text: "PASS: w1", refs: [] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      assert.equal(h.sent.filter((s) => s.to === "lead-old").length, 0);
      const toNew = h.sent.filter((s) => s.to === "lead-new");
      assert.equal(toNew.length, 1, JSON.stringify(h.sent));
      assert.match(toNew[0].text, new RegExp(`Watch ${id} complete`));
      assert.match(toNew[0].text, /Watch owner lead-old is retired; the watch is now yours as the lane's lead/);
      assert.match(toNew[0].text, new RegExp(`vs watch cancel ${id}`));
      assert.equal(h.watch.get(id).pings[0].to, "lead-new");
      // idea-418: the first fallback delivery re-owned the set, so the successor may cancel it.
      assert.equal(h.watch.get(id).owner, "lead-new");
      assert.equal(h.watch.get(id).reowned?.[0]?.from, "lead-old");
      assert.equal(h.watch.get(id).reowned?.[0]?.reason, "retired-owner delivery");
    } finally {
      h.stop();
    }
  }),
);

test(
  "plugin (idea-871): a live '(old)'-titled lead that armed the watch is skipped: the ping goes to the new lead, the old one gets nothing",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-old", { ...mk("lead-old", "lead"), title: "(old) Bug1" }],
      ["lead-new", mk("lead-new", "lead")],
      ["w-1", mk("w-1", "worker")],
    ]);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-old", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: now - 1000 });
    const h = await pluginHarness(sb, agents);
    try {
      writeLog(sb, [{ ts: iso(now), agent: "w-1", lane: "vibesquad", type: "done", text: "PASS: w1", refs: [] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      assert.equal(h.sent.filter((s) => s.to === "lead-old").length, 0, JSON.stringify(h.sent));
      const toNew = h.sent.filter((s) => s.to === "lead-new" && s.text.includes(`Watch ${id}`));
      assert.equal(toNew.length, 1, JSON.stringify(h.sent));
    } finally {
      h.stop();
    }
  }),
);

test(
  "plugin (idea-871): a former-lead owner gets nothing; a lone '(old)' lead with no successor keeps today's delivery",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-old", { ...mk("lead-old", "lead"), title: "(old) Bug1" }],
      ["w-1", mk("w-1", "worker")],
    ]);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-old", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: now - 1000 });
    const h = await pluginHarness(sb, agents);
    try {
      writeLog(sb, [{ ts: iso(now), agent: "w-1", lane: "vibesquad", type: "done", text: "PASS: w1", refs: [] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      const toOld = h.sent.filter((s) => s.to === "lead-old" && s.text.includes(`Watch ${id}`));
      assert.equal(toOld.length, 1, "no lead at all: the owner still gets its ping");
    } finally {
      h.stop();
    }
  }),
);

test(
  "plugin (idea-418): a stall ping for a retired owner re-owns the still-armed set, which the successor may then cancel",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-old", mk("lead-old", "former-lead")],
      ["lead-new", mk("lead-new", "lead")],
      ["w-1", mk("w-1", "worker", "vibesquad", { "vs.parent": "lead-new" })],
      ["w-2", mk("w-2", "worker", "vibesquad", { "vs.parent": "lead-new" })],
    ]);
    const now = Date.now();
    const { id } = addWatch(
      { owner: "lead-old", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }, { kind: "agent", ref: "w-2" }] },
      { home: sb.home, now: now - 1000 },
    );
    const h = await pluginHarness(sb, agents);
    try {
      writeLog(sb, [{ ts: iso(now), agent: "w-1", lane: "vibesquad", type: "blocker", text: "BLOCKED: w1 needs a decision", refs: [] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      const first = h.sent.filter((s) => s.to === "lead-new" && s.text.includes(`Watch ${id}`));
      assert.equal(first.length, 1, JSON.stringify(h.sent));
      assert.match(first[0].text, /the watch is now yours/);
      const set = listWatches({ owner: "lead-new" }, { home: sb.home }).find((x) => x.id === id);
      assert.ok(set, "the armed set is listed under the successor");
      assert.equal(set.status, "armed");
      assert.equal(listWatches({ owner: "lead-old" }, { home: sb.home }).length, 0);
      // The successor (owner now) passes the verb's owner rule.
      const res = cancelWatch(id, "lead-new", { home: sb.home, allow: (x) => x.owner === "lead-new" });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(h.sent.filter((s) => s.to === "lead-old").length, 0);
    } finally {
      h.stop();
    }
  }),
);

test(
  "plugin (idea-418): an owner the refresh cannot read (hiccup) only reroutes the ping; the set is not re-owned",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-new", mk("lead-new", "lead")],
      ["w-1", mk("w-1", "worker")],
    ]);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-ghost", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: now - 1000 });
    const h = await pluginHarness(sb, agents);
    try {
      writeLog(sb, [{ ts: iso(now), agent: "w-1", lane: "vibesquad", type: "done", text: "PASS: w1", refs: [] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      const toNew = h.sent.filter((s) => s.to === "lead-new");
      assert.equal(toNew.length, 1, JSON.stringify(h.sent));
      assert.match(toNew[0].text, /Watch owner lead-ghost is retired; delivered to you as the lane's lead\./);
      assert.equal(h.watch.get(id).owner, "lead-ghost", "no positive retired read: ownership unchanged");
    } finally {
      h.stop();
    }
  }),
);

test(
  "plugin: the hold is per owner: an Overlord watching a feature-lane worker does not swallow that lane lead's normal wake",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["ovl", mk("ovl", "lead", "vibesquad")],
      ["lead-fa", mk("lead-fa", "lead", "feat-alpha")],
      ["w-9", mk("w-9", "worker", "feat-alpha")],
    ]);
    const now = Date.now();
    const { id } = addWatch({ owner: "ovl", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-9" }] }, { home: sb.home, now: now - 1000 });
    const h = await pluginHarness(sb, agents);
    try {
      writeLog(sb, [{ ts: iso(now), agent: "w-9", lane: "feat-alpha", type: "done", text: "PASS: w9", refs: [] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      const toOvl = h.sent.filter((s) => s.to === "ovl");
      const toFa = h.sent.filter((s) => s.to === "lead-fa");
      assert.equal(toOvl.length, 1);
      assert.match(toOvl[0].text, new RegExp(`Watch ${id} complete`));
      assert.equal(toFa.length, 1);
      assert.match(toFa[0].text, /\[done\] PASS: w9/);
    } finally {
      h.stop();
    }
  }),
);

test(
  "plugin: a ping waiting for a busy owner survives a server restart and is delivered exactly once by the next server",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-1", { ...mk("lead-1", "lead"), status: "running" }],
      ["w-1", mk("w-1", "worker")],
    ]);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: now - 1000 });
    const a = await pluginHarness(sb, agents);
    writeLog(sb, [{ ts: iso(now), agent: "w-1", lane: "vibesquad", type: "done", text: "PASS: w1", refs: [] }]);
    a.scanLogs(false);
    await a.watch.tick();
    await wait(150);
    assert.equal(a.sent.length, 0, "the lead is mid-turn: held");
    assert.ok(a.watch.get(id).firedAt);
    assert.equal(a.watch.get(id).pings[0].attemptedAt, undefined);
    a.stop(); // server restart: the in-memory pendingWake is gone

    agents.get("lead-1").status = "idle";
    const b = await pluginHarness(sb, agents);
    try {
      await b.watch.tick();
      await wait(150);
      await b.watch.tick();
      assert.equal(a.sent.length, 0);
      assert.equal(b.sent.length, 1);
      assert.match(b.sent[0].text, new RegExp(`Watch ${id} complete`));
      assert.equal(b.watch.get(id).pings.length, 1, "redelivered, not re-fired");
    } finally {
      b.stop();
    }
    const c = await pluginHarness(sb, agents);
    try {
      await c.watch.tick();
      await wait(100);
      assert.equal(c.sent.length, 0, "attempted: never again");
    } finally {
      c.stop();
    }
  }),
);

test(
  "plugin: an over-long watch ping is merged by the Flash worker and the merged digest is delivered to the owner",
  withPluginEnv(async (sb) => {
    const refs = ["w-1", "w-2", "w-3", "w-4", "w-5", "w-6"];
    const agents = new Map([["lead-1", mk("lead-1", "lead")], ...refs.map((r) => [r, mk(r, "worker")])]);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: refs.map((ref) => ({ kind: "agent", ref })) }, { home: sb.home, now: now - 1000 });
    const spawns = [];
    const h = await pluginHarness(sb, agents, {
      create: async (payload) => {
        spawns.push(payload);
        return { id: "flash-1", waitForFinish: async () => ({ status: "idle" }) };
      },
      timelineFor: (aid) => (aid === "flash-1" ? [{ item: { type: "assistant_message", text: "MERGED: 6 done, all PASS" } }] : []),
    });
    try {
      writeLog(sb, refs.map((ref, i) => ({ ts: iso(now + i), agent: ref, lane: "vibesquad", type: "done", text: longReport(ref), refs: [] })));
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      await h.watch.tick();
      const toLead = h.sent.filter((s) => s.to === "lead-1");
      assert.equal(spawns.length, 1, "one Flash worker spawned");
      assert.equal(toLead.length, 1, JSON.stringify(h.sent));
      assert.match(toLead[0].text, /MERGED: 6 done, all \[verdict↑\]/, "idea-883: the merge worker's verdict word is masked");
      assert.match(toLead[0].text, /^Verdicts \(read in code[^\n]*\n- agent w-1: NO VERDICT\n/, "idea-883: the code-read verdict block leads");
      assert.doesNotMatch(toLead[0].text, /\(\+\d+ chars, see vs log\)$/, "no truncated fallback when the merge succeeds");
    } finally {
      h.stop();
    }
  }),
);

test(
  "plugin (idea-418): an over-long completion ping for a retired owner spawns the Flash merge for the successor; the fired set stays history",
  withPluginEnv(async (sb) => {
    const refs = ["w-1", "w-2", "w-3", "w-4", "w-5", "w-6"];
    const agents = new Map([
      ["lead-old", mk("lead-old", "former-lead")],
      ["lead-new", mk("lead-new", "lead")],
      ...refs.map((r) => [r, mk(r, "worker")]),
    ]);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-old", team: "vibesquad", lane: "vibesquad", items: refs.map((ref) => ({ kind: "agent", ref })) }, { home: sb.home, now: now - 1000 });
    const spawns = [];
    const h = await pluginHarness(sb, agents, {
      create: async (payload) => {
        spawns.push(payload);
        return { id: "flash-1", waitForFinish: async () => ({ status: "idle" }) };
      },
      timelineFor: (aid) => (aid === "flash-1" ? [{ item: { type: "assistant_message", text: "MERGED: 6 done, all PASS" } }] : []),
    });
    try {
      writeLog(sb, refs.map((ref, i) => ({ ts: iso(now + i), agent: ref, lane: "vibesquad", type: "done", text: longReport(ref), refs: [] })));
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      await h.watch.tick();
      assert.equal(spawns.length, 1, "one Flash worker spawned");
      assert.equal(h.sent.filter((s) => s.to === "lead-old").length, 0, "nothing goes to the retired owner");
      const toNew = h.sent.filter((s) => s.to === "lead-new");
      assert.equal(toNew.length, 1, JSON.stringify(h.sent));
      assert.match(toNew[0].text, /MERGED: 6 done, all \[verdict↑\]/);
      // W4 marks the ping attempted before the spawn: the fired set has nothing left to send or cancel, so it is not re-owned.
      const set = h.watch.get(id);
      assert.ok(set.firedAt && set.pings.every((p) => p.attemptedAt));
      assert.equal(set.owner, "lead-old");
      assert.equal(set.reowned, undefined);
    } finally {
      h.stop();
    }
  }),
);

test(
  "plugin (idea-418): an over-long stall ping for a retired owner spawns the Flash merge for the successor and re-owns the still-armed set",
  withPluginEnv(async (sb) => {
    const refs = ["w-1", "w-2", "w-3", "w-4", "w-5", "w-6"];
    const agents = new Map([
      ["lead-old", mk("lead-old", "former-lead")],
      ["lead-new", mk("lead-new", "lead")],
      ...refs.map((r) => [r, mk(r, "worker")]),
    ]);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-old", team: "vibesquad", lane: "vibesquad", items: refs.map((ref) => ({ kind: "agent", ref })) }, { home: sb.home, now: now - 1000 });
    const spawns = [];
    const h = await pluginHarness(sb, agents, {
      create: async (payload) => {
        spawns.push(payload);
        return { id: "flash-1", waitForFinish: async () => ({ status: "idle" }) };
      },
      timelineFor: (aid) => (aid === "flash-1" ? [{ item: { type: "assistant_message", text: "MERGED: 5 blocked" } }] : []),
    });
    try {
      // Five long blockers (w-6 still running): one stall ping over DIGEST_MERGE_MAX, and the set stays armed.
      writeLog(sb, refs.slice(0, 5).map((ref, i) => ({ ts: iso(now + i), agent: ref, lane: "vibesquad", type: "blocker", text: `BLOCKED: ${longReport(ref)}`, refs: [] })));
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      await h.watch.tick();
      const set = h.watch.get(id);
      assert.ok(!set.firedAt, "the set is still armed");
      assert.ok(set.pings[0].text.length > DIGEST_MERGE_MAX, `stall ping is over-long (${set.pings[0].text.length})`);
      assert.equal(spawns.length, 1, "one Flash worker spawned");
      assert.equal(h.sent.filter((s) => s.to === "lead-old").length, 0, "nothing goes to the retired owner");
      const toNew = h.sent.filter((s) => s.to === "lead-new");
      assert.equal(toNew.length, 1, JSON.stringify(h.sent));
      assert.match(toNew[0].text, /MERGED: 5 blocked/);
      assert.equal(set.owner, "lead-new", "the digest path adopts the armed set for the successor");
      assert.deepEqual(set.reowned.map((r) => [r.from, r.reason]), [["lead-old", "retired-owner delivery"]]);
      assert.equal(cancelWatch(id, "lead-new", { home: sb.home, allow: (x) => x.owner === "lead-new" }).ok, true);
    } finally {
      h.stop();
    }
  }),
);

test(
  "plugin: a failed Flash merge falls back to the truncated raw text, delivered once",
  withPluginEnv(async (sb) => {
    const refs = ["w-1", "w-2", "w-3", "w-4", "w-5", "w-6"];
    const agents = new Map([["lead-1", mk("lead-1", "lead")], ...refs.map((r) => [r, mk(r, "worker")])]);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: refs.map((ref) => ({ kind: "agent", ref })) }, { home: sb.home, now: now - 1000 });
    const spawns = [];
    const h = await pluginHarness(sb, agents, {
      create: async () => {
        spawns.push(1);
        return { id: "flash-1", waitForFinish: async () => ({ status: "error" }) };
      },
      timelineFor: () => [],
    });
    try {
      writeLog(sb, refs.map((ref, i) => ({ ts: iso(now + i), agent: ref, lane: "vibesquad", type: "done", text: longReport(ref), refs: [] })));
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      await h.watch.tick();
      const toLead = h.sent.filter((s) => s.to === "lead-1");
      assert.equal(spawns.length, 1, "one Flash worker was attempted");
      assert.equal(toLead.length, 1, JSON.stringify(h.sent));
      assert.match(toLead[0].text, /\(\+\d+ chars, see vs log\)$/, "truncated raw fallback delivered");
      assert.doesNotMatch(toLead[0].text, /MERGED/, "no merged digest on failure");
    } finally {
      h.stop();
    }
  }),
);

test("F6: cancelWatch honours an `allow(set)` predicate and never flips the set when refused", () => {
  const sb = sandbox();
  try {
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "suite" }] }, { home: sb.home, now: T0 });
    const refused = cancelWatch(id, "lead-2", { home: sb.home, now: T0 + 1, allow: (set) => set.owner === "lead-2" });
    assert.equal(refused.ok, false);
    assert.equal(refused.refused, true);
    assert.match(refused.error, /only its owner or the same-Squad Overlord may cancel/);
    const still = listWatches({ owner: "lead-1" }, { home: sb.home })[0];
    assert.equal(still.status, "armed");
    assert.equal(still.cancelledBy, undefined);
    assert.deepEqual(cancelWatch(id, "lead-1", { home: sb.home, now: T0 + 2, allow: (set) => set.owner === "lead-1" }), { ok: true, id });
    // no predicate = legacy trust-the-caller behaviour (W1 callers that already authorized)
    const other = addWatch({ owner: "lead-3", team: "vibesquad", lane: "x", items: [{ kind: "suite" }] }, { home: sb.home, now: T0 }).id;
    assert.deepEqual(cancelWatch(other, "anyone", { home: sb.home, now: T0 + 3 }), { ok: true, id: other });
  } finally {
    sb.cleanup();
  }
});

// ---------------------------------------------------------------------------
// idea-160: idle-no-report escalation (owner re-ping, then Overlord, plus one auto-nudge)
// ---------------------------------------------------------------------------

function escEngine(sb, extra = {}) {
  const nudges = [];
  const r = engineFor(sb, { nudge: (ref, text) => nudges.push({ ref, text }), ...extra });
  return { ...r, nudges };
}

test("escalation: idle-no-report stall ping, then owner re-ping 25 min later, then Overlord 25 min after that; each once; one nudge", async () => {
  const sb = sandbox();
  try {
    const { id } = addWatch({ owner: "lead-1", team: "t", lane: "l", items: [{ kind: "agent", ref: "w-idle" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock, nudges } = escEngine(sb);
    engine.onRunnerEvent(agentEv("w-idle", "idle"));
    await engine.tick();
    clock.t = T0 + 16 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 1, "stall ping");
    assert.equal(delivered[0].target, undefined);
    clock.t = T0 + 16 * MIN + 24 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 1, "inside the escalation window");
    assert.equal(nudges.length, 0);
    clock.t = T0 + 16 * MIN + 25 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 2);
    assert.equal(delivered[1].target, "owner");
    assert.match(delivered[1].text, /still idle/i);
    assert.equal(nudges.length, 1);
    assert.equal(nudges[0].ref, "w-idle");
    assert.match(nudges[0].text, /went idle without a report/);
    assert.doesNotMatch(nudges[0].text, /push your|commit \+ push/i, "idea-2037: the nudge must never tell a worker to push");
    assert.match(nudges[0].text, /never push/i);
    clock.t += 24 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 2);
    clock.t += 1 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 3);
    assert.equal(delivered[2].target, "overlord");
    for (let i = 0; i < 4; i++) {
      clock.t += 30 * MIN;
      await engine.tick();
    }
    assert.equal(delivered.length, 4, "stall, esc1, esc2, then the one completion ping; each once");
    assert.equal(delivered.filter((d) => d.pingKey === "done").length, 1);
    assert.equal(nudges.length, 1, "nudge once");
    assert.ok(engine.get(id).firedAt, "the set closes after the last step");
  } finally {
    sb.cleanup();
  }
});

test("escalation: escalateMin is configurable per set; nudge:false in engine opts is off by omitting the hook", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", stallMin: 5, escalateMin: 3, items: [{ kind: "agent", ref: "w-idle" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = engineFor(sb);
    engine.onRunnerEvent(agentEv("w-idle", "idle"));
    await engine.tick();
    clock.t = T0 + 6 * MIN;
    await engine.tick();
    clock.t += 3 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 2);
    clock.t += 3 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 3);
    assert.equal(delivered[2].target, "overlord");
  } finally {
    sb.cleanup();
  }
});

test("escalation stops when the worker starts a turn or reports", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", team: "t", lane: "l", items: [{ kind: "agent", ref: "w-a" }, { kind: "agent", ref: "w-b" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock, nudges } = escEngine(sb);
    engine.onRunnerEvent(agentEv("w-a", "idle"));
    engine.onRunnerEvent(agentEv("w-b", "idle"));
    await engine.tick();
    clock.t = T0 + 16 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 1);
    // w-a starts a turn (nudge from nobody, e.g. the lead), w-b reports
    clock.t = T0 + 30 * MIN;
    engine.onRunnerEvent(agentEv("w-a", "running", { turnStartedAt: clock.t }));
    engine.onLogEntry("t", doneEntry("w-b", clock.t));
    clock.t = T0 + 16 * MIN + 26 * MIN;
    engine.onRunnerEvent({ kind: "timeline", agentId: "w-a" });
    await engine.tick();
    assert.equal(delivered.length, 1, "no escalation for a running or reported worker");
    assert.equal(nudges.length, 0);
  } finally {
    sb.cleanup();
  }
});

test("escalation: only idle-no-report stalls escalate (a closed worker is not nudged or escalated)", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", team: "t", lane: "l", items: [{ kind: "agent", ref: "w-x" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock, nudges } = escEngine(sb);
    engine.onRunnerEvent(agentEv("w-x", "closed"));
    await engine.tick();
    assert.equal(delivered.length, 1, "stall ping for closed");
    clock.t = T0 + 120 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.equal(nudges.length, 0);
  } finally {
    sb.cleanup();
  }
});

test("escalation: a cancelled set never escalates", async () => {
  const sb = sandbox();
  try {
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-idle" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock, nudges } = escEngine(sb);
    engine.onRunnerEvent(agentEv("w-idle", "idle"));
    await engine.tick();
    clock.t = T0 + 16 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 1);
    cancelWatch(id, "lead-1", { home: sb.home, now: clock.t });
    clock.t += 100 * MIN;
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.equal(nudges.length, 0);
  } finally {
    sb.cleanup();
  }
});

test("escalation (H1): siblings finishing after the stall ping do not close the set; it escalates, then completes once", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", team: "t", lane: "l", items: [{ kind: "agent", ref: "w-idle" }, { kind: "agent", ref: "w-a" }, { kind: "agent", ref: "w-b" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock, nudges } = escEngine(sb);
    for (const id of ["w-idle", "w-a", "w-b"]) engine.onRunnerEvent(agentEv(id, "idle"));
    await engine.tick();
    clock.t = T0 + 16 * MIN;
    await engine.tick(); // stall ping (w-idle; w-a/w-b stall too unless they report): report them first
    clock.t = T0 + 20 * MIN;
    engine.onLogEntry("t", doneEntry("w-a", clock.t));
    engine.onLogEntry("t", doneEntry("w-b", clock.t));
    await engine.tick();
    assert.equal(engine.list()[0].firedAt, undefined, "the set stays armed while the idle worker owes escalation");
    clock.t = T0 + 16 * MIN + 25 * MIN;
    await engine.tick();
    assert.equal(delivered.at(-1).target, "owner");
    assert.equal(nudges.length, 1);
    clock.t += 25 * MIN;
    await engine.tick();
    assert.equal(delivered.at(-1).target, "overlord");
    // escalation exhausted: the completion ping may now close the set, and nothing escalates afterwards
    clock.t += 5 * MIN;
    await engine.tick();
    assert.ok(engine.list()[0].firedAt, "completion fires after the escalation is exhausted");
    const n = delivered.length;
    clock.t += 200 * MIN;
    await engine.tick();
    assert.equal(delivered.length, n);
    assert.equal(nudges.length, 1);
  } finally {
    sb.cleanup();
  }
});

test("escalation (H1): a 1-of-1 idle set escalates owner then Overlord", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-only" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = escEngine(sb);
    engine.onRunnerEvent(agentEv("w-only", "idle"));
    await engine.tick();
    clock.t = T0 + 16 * MIN;
    await engine.tick();
    clock.t += 25 * MIN;
    await engine.tick();
    clock.t += 25 * MIN;
    await engine.tick();
    assert.deepEqual(delivered.map((d) => d.target), [undefined, "owner", "overlord"]);
  } finally {
    sb.cleanup();
  }
});

test("escalation (H2): a turn started by our own nudge does not stop the Overlord step", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-n" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock, nudges } = escEngine(sb);
    engine.onRunnerEvent(agentEv("w-n", "idle"));
    await engine.tick();
    clock.t = T0 + 16 * MIN;
    await engine.tick();
    clock.t += 25 * MIN;
    await engine.tick(); // esc1 + nudge
    assert.equal(nudges.length, 1);
    // the worker answers the nudge: a turn starts right after, runs, and ends with no report
    clock.t += 10_000;
    engine.onRunnerEvent(agentEv("w-n", "running"));
    engine.onRunnerEvent({ kind: "turn_started", agentId: "w-n" });
    await engine.tick();
    clock.t += 2 * MIN;
    engine.onRunnerEvent(agentEv("w-n", "idle"));
    await engine.tick();
    clock.t += 30 * MIN; // idle again past stallMin, 25+ min after esc1
    await engine.tick();
    assert.equal(delivered.at(-1).target, "overlord", "still escalates to the Overlord");
    assert.equal(nudges.length, 1);
  } finally {
    sb.cleanup();
  }
});

test("escalation (H2): a real turn (not the nudge's) stops escalation, as does a report", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-r" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = escEngine(sb);
    engine.onRunnerEvent(agentEv("w-r", "idle"));
    await engine.tick();
    clock.t = T0 + 16 * MIN;
    await engine.tick();
    clock.t += 25 * MIN;
    await engine.tick(); // esc1 + nudge (ignored by this worker)
    // minutes later the lead pokes it: a real turn, no report
    clock.t += 10 * MIN;
    engine.onRunnerEvent(agentEv("w-r", "running"));
    engine.onRunnerEvent({ kind: "turn_started", agentId: "w-r" });
    await engine.tick();
    clock.t += 2 * MIN;
    engine.onRunnerEvent(agentEv("w-r", "idle"));
    await engine.tick();
    clock.t += 60 * MIN;
    await engine.tick();
    assert.equal(delivered.filter((d) => d.target === "overlord").length, 0, "a real turn ends the episode");
  } finally {
    sb.cleanup();
  }
});

test("escalation (Medium): a tick before the first agent snapshot holds the state, then resumes", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-s" }] }, { home: sb.home, now: T0 });
    const clock = { t: T0 };
    const a = escEngine(sb, { clock });
    a.engine.onRunnerEvent(agentEv("w-s", "idle"));
    await a.engine.tick();
    clock.t = T0 + 16 * MIN;
    await a.engine.tick();
    clock.t += 25 * MIN;
    await a.engine.tick(); // esc1
    clock.t += 24 * MIN;
    // restart: a tick runs before any snapshot arrives
    const b = escEngine(sb, { clock });
    clock.t += 1 * MIN;
    await b.engine.tick();
    assert.equal(b.delivered.length, 0, "nothing fires before the first snapshot");
    assert.equal(b.engine.list()[0].items[0].reason, "idle-no-report", "the idle state is held, not reset to no-events");
    b.engine.onRunnerEvent(agentEv("w-s", "idle"));
    await b.engine.tick();
    assert.equal(b.delivered.length, 1);
    assert.equal(b.delivered[0].target, "overlord", "resumes at the Overlord step");
  } finally {
    sb.cleanup();
  }
});

test("escalation survives a server restart: persisted steps are not re-fired, the pending one still fires", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", team: "t", lane: "l", items: [{ kind: "agent", ref: "w-idle" }] }, { home: sb.home, now: T0 });
    const clock = { t: T0 };
    let a = escEngine(sb, { clock });
    a.engine.onRunnerEvent(agentEv("w-idle", "idle"));
    await a.engine.tick();
    clock.t = T0 + 16 * MIN;
    await a.engine.tick();
    clock.t += 25 * MIN;
    await a.engine.tick();
    assert.equal(a.delivered.length, 2);
    // restart: a new engine on the same home
    const b = escEngine(sb, { clock });
    b.engine.onRunnerEvent(agentEv("w-idle", "idle"));
    await b.engine.tick();
    assert.equal(b.delivered.length, 0, "stall + owner re-ping not re-sent");
    assert.equal(b.nudges.length, 0, "nudge not re-sent");
    clock.t += 25 * MIN;
    await b.engine.tick();
    assert.equal(b.delivered.length, 1);
    assert.equal(b.delivered[0].target, "overlord");
  } finally {
    sb.cleanup();
  }
});

// ---------------------------------------------------------------------------
// idea-160 R3: plugin-level Overlord fallback chain + idle nudge (resolveWatchOverlord / nudgeIdleWorker)
// ---------------------------------------------------------------------------

const ag = (id, team, lane, role, status = "idle") => ({
  id,
  title: id,
  cwd: `/projects/${team === "efi" ? "EFI" : team === "nf" ? "NF" : "VibeSquad"}`,
  status,
  provider: "claude",
  labels: { team, lane, role },
});

/** Runs a watch through stall + esc1 + esc2 on a fake clock inside the real plugin; returns what each agent was sent and the plugin log. */
async function escalateInPlugin(sb, agents, { team, lane, owner = "own", worker = "w", onRefresh } = {}) {
  const clock = { t: Date.now() };
  addWatch({ owner, team, lane, items: [{ kind: "agent", ref: worker }] }, { home: sb.home, now: clock.t });
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = console.error = (...a) => void logs.push(a.join(" "));
  const h = await pluginHarness(sb, agents, { watchSets: { now: () => clock.t }, onRefresh });
  const step = async (min) => {
    clock.t += min * MIN;
    await h.watch.tick();
    await wait(250);
    await h.watch.tick();
  };
  try {
    await h.watch.tick();
    await step(16);
    await step(26);
    await step(26);
  } finally {
    console.log = origLog;
    console.error = origErr;
    h.stop();
  }
  return { sent: h.sent, logs };
}

const esc2 = /escalation 2\/2/;

test(
  "plugin R3: Overlord step goes to the Squad's flagged hub Lead (EFI), the owner gets the stall + esc1 pings",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["own", ag("own", "efi", "main-game", "lead")],
      ["hub", ag("hub", "efi", "efi", "lead")],
      ["vs-hub", ag("vs-hub", "vibesquad", "vibesquad", "lead")],
      ["w", ag("w", "efi", "main-game", "worker")],
    ]);
    const { sent, logs } = await escalateInPlugin(sb, agents, { team: "efi", lane: "main-game" });
    assert.equal(sent.filter((x) => x.to === "hub" && esc2.test(x.text)).length, 1, JSON.stringify(sent));
    assert.equal(sent.filter((x) => x.to === "own" && /escalation 1\/2/.test(x.text)).length, 1);
    assert.equal(sent.filter((x) => x.to === "vs-hub").length, 0);
    assert.ok(!logs.some((l) => /escalation 2 goes to/.test(l)), "no fallback needed");
  }),
);

test(
  "plugin R3: a Squad with no hub flag but lane id == team id still resolves its hub Lead (isHubCwd fallback)",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["own", ag("own", "nf", "ln", "lead")],
      ["hub", ag("hub", "nf", "nf", "lead")],
      ["w", ag("w", "nf", "ln", "worker")],
    ]);
    const { sent } = await escalateInPlugin(sb, agents, { team: "nf", lane: "ln" });
    assert.equal(sent.filter((x) => x.to === "hub" && esc2.test(x.text)).length, 1, JSON.stringify(sent));
  }),
);

test(
  "plugin R3: no live hub Lead in the Squad -> the vibesquad Overlord, logged",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["own", ag("own", "efi", "main-game", "lead")],
      ["vs-hub", ag("vs-hub", "vibesquad", "vibesquad", "lead")],
      ["w", ag("w", "efi", "main-game", "worker")],
    ]);
    const { sent, logs } = await escalateInPlugin(sb, agents, { team: "efi", lane: "main-game" });
    assert.equal(sent.filter((x) => x.to === "vs-hub" && esc2.test(x.text)).length, 1, JSON.stringify(sent));
    assert.ok(logs.some((l) => /escalation 2 goes to the vibesquad Overlord vs-hub/.test(l)), logs.join("\n"));
  }),
);

test(
  "plugin R3: no Overlord anywhere -> the watch owner's target, logged (the ping is not dropped)",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["own", ag("own", "efi", "main-game", "lead")],
      ["w", ag("w", "efi", "main-game", "worker")],
    ]);
    const { sent, logs } = await escalateInPlugin(sb, agents, { team: "efi", lane: "main-game" });
    assert.equal(sent.filter((x) => x.to === "own" && esc2.test(x.text)).length, 1, JSON.stringify(sent));
    assert.ok(logs.some((l) => /no live Overlord anywhere; escalation 2 goes to the owner's target own/.test(l)), logs.join("\n"));
  }),
);

test(
  "plugin R3: nudgeIdleWorker sends the nudge once to an idle worker",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["own", ag("own", "efi", "main-game", "lead")],
      ["w", ag("w", "efi", "main-game", "worker")],
    ]);
    const { sent } = await escalateInPlugin(sb, agents, { team: "efi", lane: "main-game" });
    assert.equal(sent.filter((x) => x.to === "w" && /went idle without a report/.test(x.text)).length, 1, JSON.stringify(sent));
  }),
);

test(
  "plugin R3: nudgeIdleWorker never sends to a worker that is running at send time",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["own", ag("own", "efi", "main-game", "lead")],
      ["w", ag("w", "efi", "main-game", "worker")],
    ]);
    // the worker is idle for the engine's snapshots, then busy by the time the nudge re-reads it
    // reads of "w": 1 first tick, 2 stall tick, 3 esc1 tick (engine snapshot), 4 = the nudge's own re-read
    let reads = 0;
    const onRefresh = (id) => {
      if (id === "w" && ++reads >= 4) agents.get("w").status = "running";
    };
    const { sent } = await escalateInPlugin(sb, agents, { team: "efi", lane: "main-game", onRefresh });
    assert.equal(sent.filter((x) => x.to === "w").length, 0, JSON.stringify(sent));
  }),
);

test("idea-3037: engine never sends the worker-only idle nudge to role=lead or role=brainstorm, while idle workers still get it", async () => {
  const sb = sandbox();
  try {
    addWatch(
      {
        owner: "overlord",
        team: "vibesquad",
        lane: "vibesquad",
        items: [
          { kind: "agent", ref: "lead-idle" },
          { kind: "agent", ref: "buddy-idle" },
          { kind: "agent", ref: "worker-idle" },
        ],
      },
      { home: sb.home, now: T0 },
    );
    const { engine, clock, nudges } = escEngine(sb);
    engine.onRunnerEvent({
      kind: "roster",
      agents: [
        { id: "lead-idle", status: "idle", labels: { role: "lead" } },
        { id: "buddy-idle", status: "idle", labels: { role: "brainstorm" } },
        { id: "worker-idle", status: "idle", labels: { role: "worker" } },
      ],
    });
    await engine.tick();
    clock.t = T0 + 16 * MIN;
    await engine.tick(); // stall ping
    clock.t += 26 * MIN;
    await engine.tick(); // esc1 + worker-only nudge
    assert.deepEqual(
      nudges.map((n) => n.ref),
      ["worker-idle"],
      `only worker should be nudged, got: ${JSON.stringify(nudges)}`,
    );
    const items = Object.fromEntries(engine.list()[0].items.map((i) => [i.ref, i]));
    assert.equal(items["lead-idle"].nudgeDueAt, undefined);
    assert.equal(items["lead-idle"].nudgeSentAt, undefined);
    assert.equal(items["buddy-idle"].nudgeDueAt, undefined);
    assert.equal(items["buddy-idle"].nudgeSentAt, undefined);
    assert.ok(items["worker-idle"].nudgeSentAt);
  } finally {
    sb.cleanup();
  }
});

test("idea-3037: sendNudges clears a persisted nudgeDueAt for a role=lead discovered via getAgent without nudging or setting nudgeSentAt", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "overlord", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "lead-late" }] }, { home: sb.home, now: T0 });
    const { engine, clock, nudges } = escEngine(sb, {
      getAgent: async (id) => (id === "lead-late" ? { id, status: "idle", labels: { role: "lead" } } : null),
    });
    // Simulate a watch set already carrying a persisted nudgeDueAt from before this fix (no labels in memory yet).
    const file = watchesPath({ home: sb.home });
    const doc = JSON.parse(readFileSync(file, "utf8"));
    doc.sets[0].items[0].state = "stalled";
    doc.sets[0].items[0].reason = "idle-no-report";
    doc.sets[0].items[0].phase = "idle";
    doc.sets[0].items[0].stallFiredAt = new Date(T0 + 16 * MIN).toISOString();
    doc.sets[0].items[0].esc1At = new Date(T0 + 42 * MIN).toISOString();
    doc.sets[0].items[0].nudgeDueAt = new Date(T0 + 42 * MIN).toISOString();
    writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
    clock.t = T0 + 43 * MIN;
    await engine.tick();
    assert.equal(nudges.length, 0, JSON.stringify(nudges));
    const item = engine.list()[0].items[0];
    assert.equal(item.nudgeDueAt, undefined);
    assert.equal(item.nudgeSentAt, undefined);
  } finally {
    sb.cleanup();
  }
});

test(
  "idea-3037 plugin: idle role=lead and role=brainstorm never receive the worker-only idle nudge (including on live role re-check)",
  withPluginEnv(async (sb) => {
    for (const role of ["lead", "brainstorm"]) {
      const agents = new Map([
        ["own", ag("own", "efi", "efi", "lead")],
        ["target", ag("target", "efi", "design", role)],
      ]);
      const { sent } = await escalateInPlugin(sb, agents, { team: "efi", lane: "design", worker: "target" });
      assert.equal(
        sent.filter((x) => x.to === "target" && /WIP-commit|went idle without a report/.test(x.text)).length,
        0,
        `${role} must never receive worker-only idle nudge: ${JSON.stringify(sent)}`,
      );
    }
    // Defense-in-depth: even if the agent was relabeled to role=lead right before nudgeIdleWorker's live re-read, it is skipped.
    const agents = new Map([
      ["own", ag("own", "efi", "efi", "lead")],
      ["target", ag("target", "efi", "design", "worker")],
    ]);
    let reads = 0;
    const onRefresh = (id) => {
      if (id === "target" && ++reads >= 4) agents.get("target").labels = { team: "efi", lane: "design", role: "lead" };
    };
    const { sent } = await escalateInPlugin(sb, agents, { team: "efi", lane: "design", worker: "target", onRefresh });
    assert.equal(
      sent.filter((x) => x.to === "target" && /WIP-commit|went idle without a report/.test(x.text)).length,
      0,
      `relabeled lead must not be nudged at send time: ${JSON.stringify(sent)}`,
    );
  }),
);

test("idea-209/210: a cancelled set never fires again (stall or completion), also after a restart; list hides closed sets; prune at 24h", async () => {
  const sb = sandbox();
  try {
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }, { kind: "agent", ref: "w-2" }] }, { home: sb.home, now: T0 });
    const keep = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-9" }] }, { home: sb.home, now: T0 }).id;
    const a = engineFor(sb);
    a.engine.onRunnerEvent(agentEv("w-1", "running"));
    a.engine.onRunnerEvent(agentEv("w-2", "running"));
    assert.deepEqual(cancelWatch(id, "lead-1", { home: sb.home, now: T0 + 1 }), { ok: true, id });
    // Stall + completion conditions after the cancel: nothing is delivered.
    a.engine.onRunnerEvent({ kind: "roster", agents: [{ id: "w-1", status: "closed", lost: true, resumable: true }] });
    a.clock.t = T0 + 30 * MIN;
    await a.engine.tick();
    a.engine.onRunnerEvent(agentEv("w-1", "idle"));
    a.engine.onRunnerEvent(agentEv("w-2", "idle"));
    a.engine.onLogEntry("vibesquad", doneEntry("w-1", a.clock.t + 1));
    a.engine.onLogEntry("vibesquad", doneEntry("w-2", a.clock.t + 2));
    a.clock.t += 60 * MIN;
    await a.engine.tick();
    assert.equal(a.delivered.filter((d) => d.setId === id).length, 0, "no ping for the cancelled set");
    assert.equal(a.engine.get(id).firedAt, undefined);
    a.engine.stop?.();
    // Server restart: a fresh engine reloads the persisted set and still never fires it.
    const b = engineFor(sb, { clock: { t: a.clock.t + MIN } });
    b.engine.onRunnerEvent({ kind: "roster", agents: [{ id: "w-1", status: "closed", lost: true }, { id: "w-2", status: "idle" }] });
    b.clock.t += 60 * MIN;
    await b.engine.tick();
    b.clock.t += 60 * MIN;
    await b.engine.tick();
    assert.equal(b.delivered.filter((d) => d.setId === id).length, 0, "no ping after a restart");
    assert.equal(b.engine.get(id).firedAt, undefined);
    // list: default hides cancelled, --all shows it.
    assert.deepEqual(listWatches({}, { home: sb.home }).map((s) => s.id), [keep]);
    assert.equal(listWatches({ all: true }, { home: sb.home }).length, 2);
    // prune: a cancelled set older than 24h is dropped from the file on the next write.
    addWatch({ owner: "lead-1", items: [{ kind: "suite" }] }, { home: sb.home, now: T0 + 25 * 60 * MIN });
    assert.equal(listWatches({ all: true }, { home: sb.home }).some((s) => s.id === id), false, "pruned after 24h");
    b.engine.stop?.();
  } finally {
    sb.cleanup();
  }
});

// ---- idea-351 / idea-353: notices that need no decision must not cost the lead a turn -------------------------------------

test(
  "plugin idea-351: only events for agents IN the lead's watch are suppressed: an unwatched done, and a pre-watch done naming a watched agent, still wake an idle lead",
  withPluginEnv(async (sb) => {
    const agents = new Map([["lead-1", mk("lead-1", "lead")], ["w-1", mk("w-1", "worker")], ["w-2", mk("w-2", "worker")]]);
    const now = Date.now();
    addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now });
    const h = await pluginHarness(sb, agents);
    try {
      writeLog(sb, [{ ts: iso(now + 5), agent: "w-2", lane: "vibesquad", type: "done", text: "PASS: w2 unwatched", refs: [] }]);
      h.scanLogs(false);
      await wait(150);
      assert.equal(h.sent.length, 1, JSON.stringify(h.sent));
      assert.match(h.sent[0].text, /PASS: w2 unwatched/);
      writeLog(sb, [{ ts: iso(now - 60_000), agent: "w-1", lane: "vibesquad", type: "done", text: "PASS: old w1", refs: [] }]);
      h.scanLogs(false);
      await wait(200);
      assert.equal(h.sent.length, 2, "a pre-watch done is not covered by the set: it wakes");
    } finally {
      h.stop();
    }
  }),
);

test(
  "plugin idea-351: a watched worker's done is still held for the owner (one ping, no extra wake); a blocker from anyone wakes",
  withPluginEnv(async (sb) => {
    const agents = new Map([["lead-1", mk("lead-1", "lead")], ["w-1", mk("w-1", "worker")], ["w-2", mk("w-2", "worker")]]);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: now - 1000 });
    const h = await pluginHarness(sb, agents);
    try {
      writeLog(sb, [{ ts: iso(now), agent: "w-1", lane: "vibesquad", type: "done", text: "PASS: w1", refs: [] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      assert.equal(h.sent.length, 1, JSON.stringify(h.sent));
      assert.match(h.sent[0].text, new RegExp(`Watch ${id} complete`));
      writeLog(sb, [{ ts: iso(now + 20), agent: "w-2", lane: "vibesquad", type: "blocker", text: "stuck", refs: [] }]);
      h.scanLogs(false);
      await wait(150);
      assert.equal(h.sent.length, 2, "blocker always wakes");
    } finally {
      h.stop();
    }
  }),
);

test(
  "plugin idea-351 (race): a late digest PASS/done within 120s of the watch completing is covered (no extra wake); a late FAIL still wakes; an armed watch's unknown-author done for a watched agent is held",
  withPluginEnv(async (sb) => {
    const agents = new Map([["lead-1", mk("lead-1", "lead")], ["w-1", mk("w-1", "worker")], ["w-2", mk("w-2", "worker")]]);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: now - 1000 });
    const h = await pluginHarness(sb, agents);
    try {
      writeLog(sb, [{ ts: iso(now), agent: "w-1", lane: "vibesquad", type: "done", text: "PASS: w1", refs: [] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0].text, new RegExp(`Watch ${id} complete`));
      writeLog(sb, [{ ts: iso(now + 500), agent: "digest-1", lane: "vibesquad", type: "done", text: "PASS: w1 digest", refs: ["w-1"] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      assert.equal(h.sent.length, 1, "late PASS covered by the completed watch: " + JSON.stringify(h.sent));
      writeLog(sb, [{ ts: iso(now + 600), agent: "digest-1", lane: "vibesquad", type: "done", text: "FAIL: w1 late verdict", refs: ["w-1"] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      assert.equal(h.sent.length, 2, "FAIL still wakes");
      assert.match(h.sent[1].text, /FAIL: w1 late verdict/);
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-374: a late NO-VERDICT digest for a watched agent wakes the lead (it is a FAIL-class report, not a covered PASS)",
  withPluginEnv(async (sb) => {
    const agents = new Map([["lead-1", mk("lead-1", "lead")], ["w-1", mk("w-1", "worker")]]);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: now - 1000 });
    const h = await pluginHarness(sb, agents);
    try {
      writeLog(sb, [{ ts: iso(now), agent: "w-1", lane: "vibesquad", type: "done", text: "PASS: w1", refs: [] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0].text, new RegExp(`Watch ${id} complete`));
      writeLog(sb, [{ ts: iso(now + 500), agent: "digest-1", lane: "vibesquad", type: "done", text: "NO-VERDICT: w1 reviewer line missing", refs: ["w-1"] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      assert.equal(h.sent.length, 2, "late NO-VERDICT still wakes: " + JSON.stringify(h.sent));
      assert.match(h.sent[1].text, /NO-VERDICT: w1 reviewer line missing/);
    } finally {
      h.stop();
    }
  }),
);

test(
  "rn-f1a71bf4c7cd L1: a late lowercase compact FAIL digest (`verdict fail crit=1 ...`) for a watched agent wakes the lead, not a covered PASS",
  withPluginEnv(async (sb) => {
    const agents = new Map([["lead-1", mk("lead-1", "lead")], ["w-1", mk("w-1", "worker")]]);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: now - 1000 });
    const h = await pluginHarness(sb, agents);
    try {
      writeLog(sb, [{ ts: iso(now), agent: "w-1", lane: "vibesquad", type: "done", text: "PASS: w1", refs: [] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0].text, new RegExp(`Watch ${id} complete`));
      const late = ["verdict fail crit=1 major=0 minor=0 9c961780", "__Verdict fail__ crit=1"];
      for (const [i, text] of late.entries()) {
        writeLog(sb, [{ ts: iso(now + 500 + i * 100), agent: "digest-1", lane: "vibesquad", type: "done", text, refs: ["w-1"] }]);
        h.scanLogs(false);
        await h.watch.tick();
        await wait(250);
        assert.equal(h.sent.length, 2 + i, `late ${text} still wakes: ` + JSON.stringify(h.sent));
        assert.ok(h.sent[1 + i].text.includes(text), h.sent[1 + i].text);
      }
    } finally {
      h.stop();
    }
  }),
);

test(
  "plugin idea-351: an armed watch holds an unknown-author done naming its agent (no wake) and an unrelated agent's done still wakes",
  withPluginEnv(async (sb) => {
    const agents = new Map([["lead-1", mk("lead-1", "lead")], ["w-1", mk("w-1", "worker")], ["w-2", mk("w-2", "worker")]]);
    const now = Date.now();
    addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: now - 1000 });
    const h = await pluginHarness(sb, agents);
    try {
      writeLog(sb, [{ ts: iso(now), agent: "digest-9", lane: "vibesquad", type: "done", text: "done: w1 summary", refs: ["w-1"] }]);
      h.scanLogs(false);
      await wait(150);
      assert.equal(h.sent.length, 0, JSON.stringify(h.sent));
      writeLog(sb, [{ ts: iso(now + 10), agent: "w-2", lane: "vibesquad", type: "done", text: "PASS: w2", refs: [] }]);
      h.scanLogs(false);
      await wait(150);
      assert.equal(h.sent.length, 1);
    } finally {
      h.stop();
    }
  }),
);

test("idea-352: the completion ping carries each watched worker's final message once (capped, outside the merge text); a worker's own report is not duplicated", async () => {
  const sb = sandbox();
  try {
    const clock = { t: T0 };
    const long = "PASS: shipped\n" + "detail line ".repeat(300); // > REPORT_CAP and > FINAL_CAP
    const { engine, delivered } = engineFor(sb, { clock, lastMessage: async (ref) => (ref === "w-1" ? long : "PASS: own") });
    engine.onRunnerEvent(agentEv("w-1", "running"));
    engine.onRunnerEvent(agentEv("w-2", "running"));
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }, { kind: "agent", ref: "w-2" }] }, { home: sb.home, now: clock.t });
    clock.t += MIN;
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    engine.onRunnerEvent(agentEv("w-2", "idle"));
    engine.onRunnerEvent({ kind: "turn_ended", agentId: "w-1" });
    engine.onRunnerEvent({ kind: "turn_ended", agentId: "w-2" });
    // w-2 also filed its own report (author = the worker): its final must not ride the ping a second time
    engine.onLogEntry("vibesquad", { ts: iso(clock.t), agent: "w-2", lane: "vibesquad", type: "done", text: "PASS: own report", refs: ["w-2"] });
    await engine.tick();
    assert.equal(delivered.length, 1, "one completion ping");
    assert.match(delivered[0].text, new RegExp(`Watch ${id} complete`));
    assert.ok(delivered[0].text.length <= DIGEST_MERGE_MAX, "the final messages are not in the W4 merge text");
    assert.match(delivered[0].detail, /Final message of w-1 \(auto-forwarded report\):\nPASS: shipped/);
    assert.match(delivered[0].detail, /truncated; `vs status w-1`/);
    assert.ok(!delivered[0].detail.includes("w-2"), "own report: no second copy");
    assert.ok(delivered[0].detail.length < 1500, "per-item cap");
  } finally {
    sb.cleanup();
  }
});

// ---- idea-419: every relay path to an agent redacts host-path tokens (the ping text, the plain [done] wake, the W4 merge) ----
const HOSTY = /file:|%3A|%5C|Ann|Lee|Program Files|My App|[A-Za-z]:[\\/]|secret/;

test(
  "idea-419 plugin: the watch ping's item reports and the plain [done] wake line are token-redacted (encoded file://, spaced, multi-space paths); the rest stays",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-1", mk("lead-1", "lead")],
      ["w-1", mk("w-1", "worker")],
      ["w-2", mk("w-2", "worker")],
      ["w-3", mk("w-3", "worker")],
    ]);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }, { kind: "agent", ref: "w-2" }] }, { home: sb.home, now: now - 1000 });
    const h = await pluginHarness(sb, agents);
    try {
      writeLog(sb, [
        { ts: iso(now), agent: "w-1", lane: "vibesquad", type: "done", text: "PASS: fixed [a.ts](file:///C%3A/Users/Ann%20Lee/AppData/Local/VibeSquad/worktrees/VibeSquad/unit-z/server/a.ts#L3) ok", refs: [] },
        { ts: iso(now + 1), agent: "w-2", lane: "vibesquad", type: "done", text: String.raw`PASS: verified D:\work\Ann  Lee\secret.txt and file://nas/share/secret.md done`, refs: [] },
        { ts: iso(now + 2), agent: "w-3", lane: "vibesquad", type: "done", text: "PASS: w3 ran C:/Program Files/My App/x.exe, ok", refs: [] },
      ]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      await h.watch.tick();
      const toLead = h.sent.filter((s) => s.to === "lead-1");
      const ping = toLead.find((s) => s.text.includes(`Watch ${id}`));
      assert.ok(ping, JSON.stringify(toLead));
      assert.match(ping.text, /PASS: fixed \[a\.ts\]\(server\/a\.ts#L3\) ok/);
      assert.match(ping.text, /PASS: verified <host-path> and <host-path> done/);
      const normal = toLead.find((s) => s.text.startsWith("New team log event"));
      assert.ok(normal, JSON.stringify(toLead));
      assert.match(normal.text, /\[done\] PASS: w3 ran <host-path>, ok\. Run/);
      for (const s of h.sent) {
        assert.doesNotMatch(s.text, HOSTY, s.text);
        assert.doesNotMatch(s.text, /request failed|detail names a host path/, s.text);
      }
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-419 plugin: the W4 merge worker's prompt and the merged digest it returns are token-redacted",
  withPluginEnv(async (sb) => {
    const refs = ["w-1", "w-2", "w-3", "w-4", "w-5", "w-6"];
    const agents = new Map([["lead-1", mk("lead-1", "lead")], ...refs.map((r) => [r, mk(r, "worker")])]);
    const now = Date.now();
    addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: refs.map((ref) => ({ kind: "agent", ref })) }, { home: sb.home, now: now - 1000 });
    const spawns = [];
    const h = await pluginHarness(sb, agents, {
      create: async (payload) => {
        spawns.push(payload);
        return { id: "flash-1", waitForFinish: async () => ({ status: "idle" }) };
      },
      timelineFor: (aid) => (aid === "flash-1" ? [{ item: { type: "assistant_message", text: String.raw`MERGED: 6 PASS, log at C:\Users\Ann Lee\AppData\x.log ok` } }] : []),
    });
    try {
      writeLog(sb, refs.map((ref, i) => ({ ts: iso(now + i), agent: ref, lane: "vibesquad", type: "done", text: `see file:///C%3A%5CUsers%5CAnn%20Lee%5C${ref}.md ${longReport(ref)}`, refs: [] })));
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      await h.watch.tick();
      assert.equal(spawns.length, 1, "one Flash worker spawned");
      assert.doesNotMatch(spawns[0].prompt, HOSTY, "the merge worker is an agent: no host path in its prompt");
      assert.match(spawns[0].prompt, /see <host-path>/);
      const toLead = h.sent.filter((s) => s.to === "lead-1");
      assert.equal(toLead.length, 1, JSON.stringify(h.sent));
      assert.match(toLead[0].text, /MERGED: 6 \[verdict↑\], log at <host-path> ok/);
      assert.doesNotMatch(toLead[0].text, HOSTY);
    } finally {
      h.stop();
    }
  }),
);

// ---- idea-450: a worker's final message reaches its lead exactly once (watch ping OR [done] relay, never both / N times) ----

test(
  "idea-450: a watched worker's final rides the completion ping once, and a late digest [done] relay does not send it a second time",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-1", mk("lead-1", "lead")],
      ["w-1", mk("w-1", "worker")],
    ]);
    const final = "PASS 0/0/0 deadbeef\n" + "fidelity-detail ".repeat(50); // > REPORT_CAP so it rides the ping's detail
    const clock = { t: Date.now() };
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: clock.t });
    const h = await pluginHarness(sb, agents, {
      timelineFor: (aid) => (aid === "w-1" ? [{ item: { type: "assistant_message", text: final } }] : []),
      watchSets: { now: () => clock.t },
    });
    try {
      // The reviewer finishes its turn (idle + final message): the watch fires on finalText alone, before any digest [done].
      h.watch.onRunnerEvent({ kind: "turn_started", agentId: "w-1" });
      h.watch.onRunnerEvent(agentEv("w-1", "running"));
      clock.t += MIN;
      h.watch.onRunnerEvent(agentEv("w-1", "idle"));
      h.watch.onRunnerEvent({ kind: "turn_ended", agentId: "w-1" });
      clock.t += 20 * MIN;
      await h.watch.tick();
      await wait(250);
      const pings = h.sent.filter((s) => s.to === "lead-1" && s.text.includes(`Watch ${id}`));
      assert.equal(pings.length, 1, JSON.stringify(h.sent));
      assert.match(pings[0].text, /Final message of w-1 \(auto-forwarded report\):/);
      // The digest's [done] lands > COVER_AFTER_FIRE_MS after the fire: the watch no longer holds it, so it relays.
      clock.t += 601_000;
      writeLog(sb, [{ ts: iso(clock.t), agent: "dig-1", lane: "vibesquad", type: "done", text: "PASS 0/0/0 deadbeef: w1 digest verdict", refs: ["w-1"] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      const leadText = h.sent.filter((s) => s.to === "lead-1").map((s) => s.text).join("\n");
      assert.equal(leadText.split("auto-forwarded report").length - 1, 1, leadText);
      assert.ok(!leadText.includes("Worker w-1 final message"), "the relay must not re-forward the final: " + leadText);
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-450: a digest re-running `vs log done` writes a duplicate [done], but the lead is woken once (deduped relay, one forwarded final)",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-1", mk("lead-1", "lead")],
      ["w-1", mk("w-1", "worker")],
    ]);
    const h = await pluginHarness(sb, agents, {
      timelineFor: (aid) => (aid === "w-1" ? [{ item: { type: "assistant_message", text: "PASS: w1 final body" } }] : []),
    });
    try {
      const now = Date.now();
      const done = { ts: iso(now), agent: "dig-1", lane: "vibesquad", type: "done", text: "PASS 0/0/0 abc: w1 done", refs: ["w-1"] };
      writeLog(sb, [done, { ...done, ts: iso(now + 10) }]);
      h.scanLogs(false);
      await wait(250);
      const toLead = h.sent.filter((s) => s.to === "lead-1");
      const relays = toLead.filter((s) => s.text.startsWith("New team log event"));
      assert.equal(relays.length, 1, JSON.stringify(toLead));
      assert.match(toLead[0].text, /Worker w-1 final message \(auto-forwarded report\):/);
      assert.equal(toLead.map((s) => s.text).join("\n").split("auto-forwarded report").length - 1, 1, JSON.stringify(toLead));
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-450: a duplicate [done] from a SECOND digest agent (same worker + verdict, reworded) is still deduped",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-1", mk("lead-1", "lead")],
      ["w-1", mk("w-1", "worker")],
    ]);
    const h = await pluginHarness(sb, agents, {
      timelineFor: (aid) => (aid === "w-1" ? [{ item: { type: "assistant_message", text: "PASS 1/0/0 deadbeef: w1 body" } }] : []),
    });
    try {
      const now = Date.now();
      writeLog(sb, [
        { ts: iso(now), agent: "dig-1", lane: "vibesquad", type: "done", text: "PASS 1/0/0 deadbeef: w1 done", refs: ["w-1"] },
        { ts: iso(now + 10), agent: "dig-2", lane: "vibesquad", type: "done", text: "PASS 1/0/0 deadbeef: w1 done (retry)", refs: ["w-1"] },
      ]);
      h.scanLogs(false);
      await wait(250);
      const toLead = h.sent.filter((s) => s.to === "lead-1");
      const relays = toLead.filter((s) => s.text.startsWith("New team log event"));
      assert.equal(relays.length, 1, JSON.stringify(toLead));
      assert.equal(toLead.map((s) => s.text).join("\n").split("auto-forwarded report").length - 1, 1, JSON.stringify(toLead));
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-2458: a reworded 4-count duplicate [done] is deduped via parseVerdictLine (relayed once)",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-1", mk("lead-1", "lead")],
      ["w-1", mk("w-1", "worker")],
    ]);
    const h = await pluginHarness(sb, agents, {
      timelineFor: (aid) => (aid === "w-1" ? [{ item: { type: "assistant_message", text: "PASS 0/0/1/2 deadbeef: w1 body" } }] : []),
    });
    try {
      const now = Date.now();
      writeLog(sb, [
        { ts: iso(now), agent: "dig-1", lane: "vibesquad", type: "done", text: "PASS 0/0/1/2 deadbeef: first summary", refs: ["w-1"] },
        { ts: iso(now + 10), agent: "dig-2", lane: "vibesquad", type: "done", text: "PASS 0/0/1/2 deadbeef: reworded retry", refs: ["w-1"] },
        { ts: iso(now + 20), agent: "dig-3", lane: "vibesquad", type: "done", text: "PASS 0/1/2 deadbeef: canonical 3-count retry", refs: ["w-1"] },
      ]);
      h.scanLogs(false);
      await wait(250);
      const toLead = h.sent.filter((s) => s.to === "lead-1");
      const relays = toLead.filter((s) => s.text.startsWith("New team log event"));
      assert.equal(relays.length, 1, JSON.stringify(toLead));
      assert.doesNotMatch(relays[0].text, /reworded retry/, "4-count reworded duplicate must be dropped");
      assert.doesNotMatch(relays[0].text, /canonical 3-count retry/, "3-count equivalent duplicate must be dropped");
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-2458 M1: quoted PASS before a real FAIL never hides the FAIL in either order",
  withPluginEnv(async (sb) => {
    const quoted = "- PASS 0/0/0 abc1234 (round 1)";
    const quotedThenFail = `${quoted}\nFAIL 0/1/0 abc1234`;
    for (const [label, entries] of [
      ["quoted-then-fail", [quoted, quotedThenFail]],
      ["fail-then-quoted", [quotedThenFail, quoted]],
    ]) {
      const agents = new Map([
        ["lead-1", mk("lead-1", "lead")],
        ["w-1", mk("w-1", "worker")],
      ]);
      const h = await pluginHarness(sb, agents, {
        timelineFor: (aid) => (aid === "w-1" ? [{ item: { type: "assistant_message", text: quotedThenFail } }] : []),
      });
      try {
        const now = Date.now();
        writeLog(
          sb,
          entries.map((text, i) => ({ ts: iso(now + i * 10), agent: `dig-${i + 1}`, lane: "vibesquad", type: "done", text, refs: ["w-1"] })),
        );
        h.scanLogs(false);
        await wait(250);
        const toLead = h.sent.filter((s) => s.to === "lead-1");
        const forwards = toLead.map((s) => s.text).join("\n").split("auto-forwarded report").length - 1;
        assert.equal(forwards, 2, `${label}: both entries must relay, got ${JSON.stringify(toLead)}`);
        assert.match(toLead.map((s) => s.text).join("\n"), /FAIL 0\/1\/0 abc1234/, `${label}: FAIL relay must never be dropped`);
      } finally {
        h.stop();
      }
    }
  }),
);

test(
  "idea-2458 L1: distinct 4-count severities and contradictory twin PASS shas never merge in duplicateDoneRelay",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-1", mk("lead-1", "lead")],
      ["w-1", mk("w-1", "worker")],
    ]);
    const h = await pluginHarness(sb, agents, {
      timelineFor: (aid) => (aid === "w-1" ? [{ item: { type: "assistant_message", text: "FAIL 1/0/0/0 abc1234" } }] : []),
    });
    try {
      const now = Date.now();
      writeLog(sb, [
        { ts: iso(now), agent: "dig-1", lane: "vibesquad", type: "done", text: "FAIL 1/0/0/0 abc1234", refs: ["w-1"] },
        { ts: iso(now + 10), agent: "dig-2", lane: "vibesquad", type: "done", text: "FAIL 0/1/0/0 abc1234", refs: ["w-1"] },
        { ts: iso(now + 20), agent: "dig-3", lane: "vibesquad", type: "done", text: "PASS 0/0/0 abc1234 def5678", refs: ["w-1"] },
        { ts: iso(now + 30), agent: "dig-4", lane: "vibesquad", type: "done", text: "PASS 0/0/0 abc1234 9999999", refs: ["w-1"] },
      ]);
      h.scanLogs(false);
      await wait(250);
      const toLead = h.sent.filter((s) => s.to === "lead-1");
      const forwards = toLead.map((s) => s.text).join("\n").split("auto-forwarded report").length - 1;
      assert.equal(forwards, 4, JSON.stringify(toLead));
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-450 H1: an Overlord's watch ping and the lane lead's [done] relay each get the final (keyed by recipient, not worker)",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["ovl", mk("ovl", "lead", "vibesquad")],
      ["lead-fa", mk("lead-fa", "lead", "feat-alpha")],
      ["w-1", mk("w-1", "worker", "feat-alpha")],
    ]);
    const final = "PASS 0/0/0 deadbeef\n" + "fidelity-detail ".repeat(50);
    const now = Date.now();
    const { id } = addWatch({ owner: "ovl", team: "vibesquad", lane: "feat-alpha", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: now - 1000 });
    const h = await pluginHarness(sb, agents, {
      timelineFor: (aid) => (aid === "w-1" ? [{ item: { type: "assistant_message", text: final } }] : []),
    });
    try {
      writeLog(sb, [{ ts: iso(now), agent: "dig-1", lane: "feat-alpha", type: "done", text: "PASS 0/0/0 deadbeef: w1 done", refs: ["w-1"] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      const toOvl = h.sent.filter((s) => s.to === "ovl").map((s) => s.text).join("\n");
      const toFa = h.sent.filter((s) => s.to === "lead-fa").map((s) => s.text).join("\n");
      assert.match(toOvl, new RegExp(`Watch ${id} complete`));
      assert.match(toOvl, /Final message of w-1 \(auto-forwarded report\):/);
      assert.match(toFa, /Worker w-1 final message \(auto-forwarded report\):/, "the lane lead's relay must still carry the final (not suppressed by the Overlord's ping): " + toFa);
    } finally {
      h.stop();
    }
  }),
);

/**
 * idea-524: `owner`'s watch on w-1 (feat-alpha) fires on w-1's final through the real watch ping (marked forwarded on delivery);
 * then (optionally after a later turn with a different final) w-1's digest dg-1 turns up orphaned (a restart left it open past
 * digestStaleMs) and the sweep runs at `now`. Returns the [done] entries the sweep wrote for w-1.
 */
async function orphanSweepAfterWatchPing(sb, owner, { laterFinal = "" } = {}) {
  const agents = new Map([
    ["ovl", mk("ovl", "lead", "vibesquad")],
    ["lead-fa", mk("lead-fa", "lead", "feat-alpha")],
    ["w-1", mk("w-1", "worker", "feat-alpha")],
  ]);
  let current = "PASS 0/0/0 deadbeef: w1 shipped";
  const clock = { t: Date.now() };
  const { id } = addWatch({ owner, team: "vibesquad", lane: "feat-alpha", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: clock.t });
  const h = await pluginHarness(sb, agents, {
    timelineFor: (aid) => (aid === "w-1" ? [{ item: { type: "assistant_message", text: current } }] : []),
    watchSets: { now: () => clock.t },
  });
  try {
    h.watch.onRunnerEvent({ kind: "turn_started", agentId: "w-1" });
    h.watch.onRunnerEvent(agentEv("w-1", "running"));
    clock.t += MIN;
    h.watch.onRunnerEvent(agentEv("w-1", "idle"));
    h.watch.onRunnerEvent({ kind: "turn_ended", agentId: "w-1" });
    clock.t += 20 * MIN;
    await h.watch.tick();
    await wait(250);
    const pings = h.sent.filter((s) => s.to === owner && s.text.includes(`Watch ${id}`));
    assert.equal(pings.length, 1, JSON.stringify(h.sent));
    assert.match(pings[0].text, /PASS 0\/0\/0 deadbeef: w1 shipped/, "the ping carried w-1's final");
    if (laterFinal) current = laterFinal;
    const now = Date.now();
    agents.set("dg-1", { ...mk("dg-1", "worker", "feat-alpha", { digestFor: "w-1" }), createdAt: iso(now - 20 * MIN) });
    assert.deepEqual(await h.stop.sweepStaleDigests(now), ["dg-1"], "the orphaned digest is archived");
    const log = join(sb.home, "teams", "vibesquad", "log.jsonl");
    const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    return lines.filter((e) => e.type === "done" && (e.refs ?? []).includes("w-1"));
  } finally {
    h.stop();
  }
}

test(
  "idea-524: orphan sweep — the lane lead's own watch ping already delivered w-1's final, so no duplicate UNVERIFIED [done]",
  withPluginEnv(async (sb) => {
    const done = await orphanSweepAfterWatchPing(sb, "lead-fa");
    assert.equal(done.length, 0, JSON.stringify(done));
  }),
);

test(
  "idea-524 H1: orphan sweep — an Overlord's watch ping does not suppress the lane lead's UNVERIFIED [done]",
  withPluginEnv(async (sb) => {
    const done = await orphanSweepAfterWatchPing(sb, "ovl");
    assert.equal(done.length, 1, JSON.stringify(done));
    assert.equal(done[0].text, "UNVERIFIED (digest orphaned): PASS 0/0/0 deadbeef: w1 shipped");
  }),
);

test(
  "idea-524: orphan sweep — a later turn's different final is still written after the lead got the earlier one",
  withPluginEnv(async (sb) => {
    const done = await orphanSweepAfterWatchPing(sb, "lead-fa", { laterFinal: "FAIL 1/0/0 cafef00d: w1 round two" });
    assert.equal(done.length, 1, JSON.stringify(done));
    assert.equal(done[0].text, "UNVERIFIED (digest orphaned): FAIL 1/0/0 cafef00d: w1 round two");
  }),
);

test(
  "idea-450 H2: digest-first order forwards once — the lead's own watch holds the [done], the watch ping is the one copy",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-1", mk("lead-1", "lead")],
      ["w-1", mk("w-1", "worker")],
    ]);
    const final = "PASS 0/0/0 deadbeef\n" + "fidelity-detail ".repeat(50);
    const now = Date.now();
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: now - 1000 });
    const h = await pluginHarness(sb, agents, {
      timelineFor: (aid) => (aid === "w-1" ? [{ item: { type: "assistant_message", text: final } }] : []),
    });
    try {
      writeLog(sb, [{ ts: iso(now), agent: "dig-1", lane: "vibesquad", type: "done", text: "PASS 0/0/0 deadbeef: w1 done", refs: ["w-1"] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      const leadText = h.sent.filter((s) => s.to === "lead-1").map((s) => s.text).join("\n");
      assert.match(leadText, new RegExp(`Watch ${id} complete`));
      assert.equal(leadText.split("auto-forwarded report").length - 1, 1, leadText);
      assert.ok(!leadText.includes("Worker w-1 final message"), "no separate relay in the digest-first order: " + leadText);
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-450: a short final (carried in the item line, no detail) is still marked forwarded, so the late [done] relay does not double it",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-1", mk("lead-1", "lead")],
      ["w-1", mk("w-1", "worker")],
    ]);
    const short = "PASS: w1 shipped";
    const clock = { t: Date.now() };
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: clock.t });
    const h = await pluginHarness(sb, agents, {
      timelineFor: (aid) => (aid === "w-1" ? [{ item: { type: "assistant_message", text: short } }] : []),
      watchSets: { now: () => clock.t },
    });
    try {
      h.watch.onRunnerEvent({ kind: "turn_started", agentId: "w-1" });
      h.watch.onRunnerEvent(agentEv("w-1", "running"));
      clock.t += MIN;
      h.watch.onRunnerEvent(agentEv("w-1", "idle"));
      h.watch.onRunnerEvent({ kind: "turn_ended", agentId: "w-1" });
      clock.t += 20 * MIN;
      await h.watch.tick();
      await wait(250);
      assert.equal(h.sent.filter((s) => s.to === "lead-1" && s.text.includes(`Watch ${id}`)).length, 1);
      // The digest's [done] lands > COVER_AFTER_FIRE_MS after the fire, so it relays (not held) — but must not re-send the short final.
      clock.t += 601_000;
      writeLog(sb, [{ ts: iso(clock.t), agent: "dig-1", lane: "vibesquad", type: "done", text: "PASS 0/0/0 abc: w1 done", refs: ["w-1"] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      const leadText = h.sent.filter((s) => s.to === "lead-1").map((s) => s.text).join("\n");
      assert.equal(leadText.split(short).length - 1, 1, "the short final appears once (item line), not again in the relay: " + leadText);
    } finally {
      h.stop();
    }
  }),
);

// ---- idea-366: a fired watch covers the subject agent's late notices for ~10 min; decision-bearing events still wake ----

/** Fire a one-item watch on w-1 for lead-1, then return the harness and the (advanceable) clock. */
async function firedWatchHarness(sb, extraAgents = []) {
  const agents = new Map([["lead-1", mk("lead-1", "lead")], ["w-1", mk("w-1", "worker")], ...extraAgents]);
  const clock = { t: Date.now() };
  const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: clock.t });
  const h = await pluginHarness(sb, agents, {
    timelineFor: (aid) => (aid === "w-1" ? [{ item: { type: "assistant_message", text: "PASS: w1 shipped" } }] : []),
    watchSets: { now: () => clock.t },
  });
  h.watch.onRunnerEvent({ kind: "turn_started", agentId: "w-1" });
  h.watch.onRunnerEvent(agentEv("w-1", "running"));
  clock.t += MIN;
  h.watch.onRunnerEvent(agentEv("w-1", "idle"));
  h.watch.onRunnerEvent({ kind: "turn_ended", agentId: "w-1" });
  clock.t += MIN;
  await h.watch.tick();
  await wait(250);
  assert.equal(h.sent.filter((s) => s.to === "lead-1" && s.text.includes(`Watch ${id}`)).length, 1, JSON.stringify(h.sent));
  return { h, clock, id };
}
const relaysTo = (h, to) => h.sent.filter((s) => s.to === to && s.text.startsWith("New team log event"));
const logLines = (sb) => readFileSync(join(sb.home, "teams", "vibesquad", "log.jsonl"), "utf8");

test(
  "idea-366: a [done] for a watched agent 5 min after its watch completed is suppressed (still logged)",
  withPluginEnv(async (sb) => {
    const { h, clock } = await firedWatchHarness(sb);
    try {
      clock.t += 5 * MIN;
      writeLog(sb, [{ ts: iso(clock.t), agent: "dig-1", lane: "vibesquad", type: "done", text: "PASS 0/0/0 abc: w1 digest verdict", refs: ["w-1"] }]);
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      assert.equal(relaysTo(h, "lead-1").length, 0, JSON.stringify(h.sent));
      assert.match(logLines(sb), /w1 digest verdict/, "the event stays in the team log");
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-366: an UNVERIFIED (digest logged nothing) [done] for a recently watched agent is suppressed",
  withPluginEnv(async (sb) => {
    const { h, clock } = await firedWatchHarness(sb);
    try {
      clock.t += 5 * MIN;
      writeLog(sb, [{ ts: iso(clock.t), agent: "dig-1", lane: "vibesquad", type: "done", text: "UNVERIFIED (digest logged nothing): w1 report unread", refs: ["w-1"] }]);
      h.scanLogs(false);
      await wait(250);
      assert.equal(relaysTo(h, "lead-1").length, 0, JSON.stringify(h.sent));
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-366: a [done] for an UNWATCHED agent still wakes the lead",
  withPluginEnv(async (sb) => {
    const { h, clock } = await firedWatchHarness(sb, [["w-2", mk("w-2", "worker")]]);
    try {
      clock.t += MIN;
      writeLog(sb, [{ ts: iso(clock.t), agent: "dig-2", lane: "vibesquad", type: "done", text: "PASS 0/0/0 abc: w2 done", refs: ["w-2"] }]);
      h.scanLogs(false);
      await wait(250);
      assert.equal(relaysTo(h, "lead-1").length, 1, JSON.stringify(h.sent));
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-366: a FAIL verdict for a watched agent after its watch ping, and a needs-you, still wake the lead",
  withPluginEnv(async (sb) => {
    const { h, clock } = await firedWatchHarness(sb);
    try {
      clock.t += 3 * MIN;
      writeLog(sb, [{ ts: iso(clock.t), agent: "dig-1", lane: "vibesquad", type: "done", text: "FAIL 1/0/0 abc: w1 regressed", refs: ["w-1"] }]);
      h.scanLogs(false);
      await wait(250);
      assert.equal(relaysTo(h, "lead-1").length, 1, "late FAIL wakes: " + JSON.stringify(h.sent));
      clock.t += MIN;
      writeLog(sb, [{ ts: iso(clock.t), agent: "w-1", lane: "vibesquad", type: "needs-you", text: "w1 needs a decision", refs: ["w-1"] }]);
      h.scanLogs(false);
      await wait(250);
      assert.equal(relaysTo(h, "lead-1").length, 2, "needs-you wakes: " + JSON.stringify(h.sent));
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-366: a [done] for a watched agent more than 10 min after the watch completed relays again",
  withPluginEnv(async (sb) => {
    const { h, clock } = await firedWatchHarness(sb);
    try {
      clock.t += 11 * MIN;
      writeLog(sb, [{ ts: iso(clock.t), agent: "dig-1", lane: "vibesquad", type: "done", text: "PASS 0/0/0 abc: w1 late", refs: ["w-1"] }]);
      h.scanLogs(false);
      await wait(250);
      assert.equal(relaysTo(h, "lead-1").length, 1, JSON.stringify(h.sent));
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-450: a new turn re-forwards a NEW final (the dedupe keys on the final hash, not the worker alone)",
  withPluginEnv(async (sb) => {
    const agents = new Map([
      ["lead-1", mk("lead-1", "lead")],
      ["w-1", mk("w-1", "worker")],
    ]);
    let final = "PASS 0/0/0 first\n" + "fidelity-detail ".repeat(50);
    const h = await pluginHarness(sb, agents, {
      timelineFor: (aid) => (aid === "w-1" ? [{ item: { type: "assistant_message", text: final } }] : []),
    });
    try {
      const now = Date.now();
      // First completion: the relay forwards the first final once (no watch).
      writeLog(sb, [{ ts: iso(now), agent: "dig-1", lane: "vibesquad", type: "done", text: "PASS 0/0/0 first: done", refs: ["w-1"] }]);
      h.scanLogs(false);
      await wait(250);
      let leadText = h.sent.filter((s) => s.to === "lead-1").map((s) => s.text).join("\n");
      assert.match(leadText, /PASS 0\/0\/0 first/);
      // A fix round produces a NEW final: it must still forward.
      final = "PASS 0/0/0 second\n" + "fidelity-detail ".repeat(50);
      writeLog(sb, [{ ts: iso(now + 1000), agent: "dig-1", lane: "vibesquad", type: "done", text: "PASS 0/0/0 second: done", refs: ["w-1"] }]);
      h.scanLogs(false);
      await wait(250);
      leadText = h.sent.filter((s) => s.to === "lead-1").map((s) => s.text).join("\n");
      assert.match(leadText, /PASS 0\/0\/0 second/, "the new final must still forward after a new turn: " + leadText);
      assert.equal(leadText.split("auto-forwarded report").length - 1, 2, "two completions, two forwarded finals: " + leadText);
    } finally {
      h.stop();
    }
  }),
);

test("idea-450 unit: finalsBlock refs = full finals delivered (short-in-itemline + long-in-detail), excluding the overflow worker; finalsTextFor drops a skip ref", () => {
  const long = (ch) => "PASS: " + ch.repeat(1300);
  const mkItem = (ref, final, report) => ({ kind: "agent", ref, state: "done", final, report });
  const set = {
    items: [
      mkItem("w-short", "PASS: short", "PASS: short"),
      mkItem("w-l1", long("a"), long("a")),
      mkItem("w-l2", long("b"), long("b")),
      mkItem("w-l3", long("c"), long("c")),
      mkItem("w-l4", long("d"), long("d")),
      mkItem("w-over", long("e"), long("e")),
    ],
  };
  const b = finalsBlock(set);
  // w-short rides the item line; w-l1..w-l4 fill FINAL_TOTAL_CAP (1200 each = 4800, so w-l4 is truncated and w-over is dropped).
  assert.ok(b.refs.includes("w-short"), "short final is marked forwarded (delivered in the item line)");
  assert.ok(b.refs.includes("w-l1") && b.refs.includes("w-l2") && b.refs.includes("w-l3"));
  assert.ok(!b.refs.includes("w-over"), "overflow worker's full final is not delivered, so it is not marked forwarded");
  assert.ok(!b.text.includes("w-over"));
  const filtered = finalsTextFor(set, ["w-l1"]);
  assert.ok(!filtered.includes("w-l1"), "finalsTextFor omits a skip ref (already delivered to this recipient)");
  assert.ok(filtered.includes("w-l2"));
});


test("idea-572: offerPending consults the teams registry (asleep) only for sets with an unsent ping", async () => {
  const sb = sandbox();
  try {
    for (let i = 0; i < 25; i++) addWatch({ owner: "lead-1", team: "quiet", lane: "quiet", items: [{ kind: "agent", ref: `q-${i}` }] }, { home: sb.home, now: T0 });
    const { id } = addWatch({ owner: "lead-1", team: "game", lane: "game", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: T0 });
    const asked = [];
    let sleepy = true;
    const { engine, delivered } = engineFor(sb, { asleep: (team) => { asked.push(team); return sleepy && team === "game"; } });
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    engine.onLogEntry("vibesquad", doneEntry("w-1", T0 + 1000));
    await engine.tick();
    assert.ok(engine.get(id).pings.length >= 1 && engine.get(id).pings.every((p) => !p.attemptedAt), "fired and held (asleep)");
    asked.length = 0;
    await engine.tick();
    assert.equal(delivered.length, 0, "asleep: still held");
    assert.ok(asked.length >= 1, "the set with an unsent ping is checked");
    assert.deepEqual([...new Set(asked)], ["game"], "the 25 sets with nothing to offer never touch the registry");
    sleepy = false;
    await engine.tick();
    assert.equal(delivered.length, 1, "delivered on the first tick after the wake");
    asked.length = 0;
    await engine.tick();
    assert.deepEqual(asked, [], "nothing unsent anywhere: zero registry reads per tick");
    assert.equal(delivered.length, 1);
  } finally {
    sb.cleanup();
  }
});

test("idea-572: isCancelled re-reads the registry only when the file changed, and still sees a cancel at once", async () => {
  const sb = sandbox();
  const fsMod = (await import("node:fs")).default;
  const realRead = fsMod.readFileSync;
  let reads = 0;
  try {
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: T0 });
    const { engine } = engineFor(sb, { attempt: false, deliver: () => {} });
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    engine.onLogEntry("vibesquad", doneEntry("w-1", T0 + 1000));
    await engine.tick();
    const key = `${id}#${engine.get(id).pings[0].key}`;
    const wp = watchesPath({ home: sb.home });
    fsMod.readFileSync = function (p, ...rest) { if (String(p) === wp) reads++; return realRead.call(this, p, ...rest); };
    for (let i = 0; i < 5; i++) assert.equal(engine.isCancelled(key), false);
    assert.equal(reads, 0, "an unchanged registry is not re-parsed per check");
    assert.deepEqual(cancelWatch(id, "lead-1", { home: sb.home, now: T0 + 5 }), { ok: true, id });
    reads = 0;
    assert.equal(engine.isCancelled(key), true, "the cancel is seen on the very next check");
    assert.equal(engine.isCancelled(key), true);
    assert.equal(reads, 1, "one re-read for the one change");
  } finally {
    fsMod.readFileSync = realRead;
    sb.cleanup();
  }
});

test(
  "idea-366 H1a: a fix-round [done] after the agent started a NEW turn (post-fire) is not swallowed by the fired watch",
  withPluginEnv(async (sb) => {
    const { h, clock } = await firedWatchHarness(sb);
    try {
      clock.t += 2 * MIN;
      h.watch.onRunnerEvent({ kind: "turn_started", agentId: "w-1" }); // the lead re-prompts the worker without a new watch
      h.watch.onRunnerEvent(agentEv("w-1", "running"));
      clock.t += MIN;
      writeLog(sb, [{ ts: iso(clock.t), agent: "dig-1", lane: "vibesquad", type: "done", text: "PASS 0/0/0 abc: w1 fix round", refs: ["w-1"] }]);
      h.scanLogs(false);
      await wait(250);
      assert.equal(relaysTo(h, "lead-1").length, 1, "the second-turn PASS wakes: " + JSON.stringify(h.sent));
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-366 H1b: a stalled item's real [done] after its set closed (sibling done) is not swallowed; the done sibling's late digest is",
  withPluginEnv(async (sb) => {
    const agents = new Map([["lead-1", mk("lead-1", "lead")], ["w-1", { ...mk("w-1", "worker"), status: "running" }], ["w-2", { ...mk("w-2", "worker"), status: "closed" }]]);
    let w1Final = false;
    const clock = { t: Date.now() };
    const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: "w-1" }, { kind: "agent", ref: "w-2" }] }, { home: sb.home, now: clock.t });
    const h = await pluginHarness(sb, agents, {
      timelineFor: (aid) => (aid === "w-1" && w1Final ? [{ item: { type: "assistant_message", text: "PASS: w1 shipped" } }] : []),
      watchSets: { now: () => clock.t },
    });
    try {
      for (const w of ["w-1", "w-2"]) {
        h.watch.onRunnerEvent({ kind: "turn_started", agentId: w });
        h.watch.onRunnerEvent(agentEv(w, "running"));
      }
      clock.t += MIN;
      h.watch.onRunnerEvent(agentEv("w-2", "closed")); // w-2 stalls (exited) before reporting: its stall ping goes first
      await h.watch.tick();
      await wait(250);
      clock.t += MIN;
      w1Final = true;
      agents.get("w-1").status = "idle";
      h.watch.onRunnerEvent(agentEv("w-1", "idle")); // then w-1 finishes: the set closes with w-2 still stalled
      h.watch.onRunnerEvent({ kind: "turn_ended", agentId: "w-1" });
      clock.t += MIN;
      await h.watch.tick();
      await wait(250);
      const set = h.watch.get(id);
      assert.ok(set.firedAt, "set closed: " + JSON.stringify(set.items));
      assert.equal(set.items.find((i) => i.ref === "w-2").state, "stalled");
      const before = relaysTo(h, "lead-1").length;
      clock.t += MIN;
      writeLog(sb, [
        { ts: iso(clock.t), agent: "dig-2", lane: "vibesquad", type: "done", text: "PASS 0/0/0 abc: w2 real report", refs: ["w-2"] },
        { ts: iso(clock.t + 1), agent: "dig-1", lane: "vibesquad", type: "done", text: "PASS 0/0/0 def: w1 late digest", refs: ["w-1"] },
      ]);
      h.scanLogs(false);
      await wait(250);
      const relays = relaysTo(h, "lead-1").slice(before).map((s) => s.text).join("\n");
      assert.match(relays, /w2 real report/, "the stalled item's report wakes: " + JSON.stringify(h.sent));
      assert.doesNotMatch(relays, /w1 late digest/, "the done item's late digest stays covered");
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-366 M1: after a restart (no turn signal) a fired watch covers a [done] at +1 min but a [done] at +5 min wakes",
  withPluginEnv(async (sb) => {
    const { h, clock, id } = await firedWatchHarness(sb);
    h.stop();
    // Simulated restart: a fresh engine/plugin over the same watches.json and log, with an empty in-memory agents map.
    const h2 = await pluginHarness(sb, new Map([["lead-1", mk("lead-1", "lead")], ["w-1", mk("w-1", "worker")]]), { watchSets: { now: () => clock.t } });
    try {
      const fired = timeOfFired(sb, id);
      clock.t = fired + MIN;
      writeLog(sb, [{ ts: iso(clock.t), agent: "dig-1", lane: "vibesquad", type: "done", text: "PASS 0/0/0 abc: w1 digest +1m", refs: ["w-1"] }]);
      h2.scanLogs(false);
      await wait(250);
      assert.equal(relaysTo(h2, "lead-1").length, 0, "+1 min covered: " + JSON.stringify(h2.sent));
      clock.t = fired + 5 * MIN;
      writeLog(sb, [{ ts: iso(clock.t), agent: "w-1", lane: "vibesquad", type: "done", text: "PASS 0/0/0 def: w1 new turn +5m", refs: ["w-1"] }]);
      h2.scanLogs(false);
      await wait(250);
      assert.equal(relaysTo(h2, "lead-1").length, 1, "+5 min wakes: " + JSON.stringify(h2.sent));
    } finally {
      h2.stop();
    }
  }),
);
const timeOfFired = (sb, id) => Date.parse(JSON.parse(readFileSync(join(sb.home, "watches.json"), "utf8")).sets.find((s) => s.id === id).firedAt);

test("idea-575: closed sets past 2h are pruned on any mutation; open and recently fired sets are kept; file round-trips", () => {
  const sb = sandbox();
  try {
    const old = addWatch({ owner: "o", items: [{ kind: "agent", ref: "a-old" }] }, { home: sb.home, now: T0 }).id;
    const fresh = addWatch({ owner: "o", items: [{ kind: "agent", ref: "a-fresh" }] }, { home: sb.home, now: T0 }).id;
    const open = addWatch({ owner: "o", items: [{ kind: "agent", ref: "a-open" }] }, { home: sb.home, now: T0 }).id;
    const file = watchesPath({ home: sb.home });
    const doc = JSON.parse(readFileSync(file, "utf8"));
    const by = (id) => doc.sets.find((s) => s.id === id);
    by(old).firedAt = iso(T0 + 1 * MIN);
    by(old).pings = [{ key: "complete", attemptedAt: iso(T0 + 2 * MIN) }];
    by(fresh).firedAt = iso(T0 + 3 * 60 * MIN - 5 * MIN); // fired 5 min before "now"
    by(fresh).pings = [{ key: "complete", attemptedAt: iso(T0 + 3 * 60 * MIN - 4 * MIN) }];
    writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
    // Any mutation (here a new add) at T0+3h prunes the 3h-old done set only.
    const now = T0 + 3 * 60 * MIN;
    const extra = addWatch({ owner: "o", items: [{ kind: "agent", ref: "a-x" }] }, { home: sb.home, now }).id;
    const ids = JSON.parse(readFileSync(file, "utf8")).sets.map((s) => s.id);
    assert.deepEqual(ids, [fresh, open, extra]);
    assert.equal(listWatches({ all: true }, { home: sb.home }).length, 3, "file round-trips and still lists");
  } finally {
    sb.cleanup();
  }
});

test("idea-575: start() prunes a closed set past retention and logs one metric line", async () => {
  const sb = sandbox();
  try {
    const clock = { t: T0 };
    const id = addWatch({ owner: "o", items: [{ kind: "agent", ref: "a-old" }] }, { home: sb.home, now: T0 }).id;
    const file = watchesPath({ home: sb.home });
    const doc = JSON.parse(readFileSync(file, "utf8"));
    doc.sets[0].firedAt = iso(T0 - 3 * 60 * MIN);
    doc.sets[0].pings = [{ key: "complete", attemptedAt: iso(T0 - 3 * 60 * MIN) }];
    writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
    const logs = [];
    const { engine } = engineFor(sb, { clock, log: (m) => logs.push(m) });
    await wait(100);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).sets.some((s) => s.id === id), false, "pruned on load");
    assert.equal(logs.filter((m) => /pruned 1 closed/.test(m)).length, 1, `one metric line: ${logs}`);
  } finally {
    sb.cleanup();
  }
});

test("idea-596: prune metric goes to the mutating engine's own log (not a shared module logger); a fired set with an unsent ping survives; cancel/reown prune", async () => {
  const sb = sandbox();
  try {
    const file = watchesPath({ home: sb.home });
    const mk = (ref) => addWatch({ owner: "o", items: [{ kind: "agent", ref }] }, { home: sb.home, now: T0 }).id;
    const stuck = mk("a-stuck"); const gone = mk("a-gone"); const live = mk("a-live");
    const doc = JSON.parse(readFileSync(file, "utf8"));
    const by = (id) => doc.sets.find((s) => s.id === id);
    by(stuck).firedAt = iso(T0 - 3 * 60 * MIN); by(stuck).pings = [{ key: "complete" }]; // >2h fired, ping never attempted
    by(gone).firedAt = iso(T0 - 3 * 60 * MIN); by(gone).pings = [{ key: "complete", attemptedAt: iso(T0 - 3 * 60 * MIN) }];
    writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
    // Engine A is created second-last, engine B last: B's log must receive the line, A's must not (the old module-level logger was last-writer-wins).
    const logsA = []; const logsB = [];
    engineFor(sb, { clock: { t: T0 + 10 * MIN }, log: (m) => logsA.push(m) });
    const { engine: b } = engineFor(sb, { clock: { t: T0 + 10 * MIN }, log: (m) => logsB.push(m) });
    await wait(150);
    const ids = JSON.parse(readFileSync(file, "utf8")).sets.map((s) => s.id);
    assert.equal(ids.includes(stuck), true, "unsent ping keeps a >2h fired set");
    assert.equal(ids.includes(gone), false);
    assert.equal(logsA.filter((m) => /pruned/.test(m)).length + logsB.filter((m) => /pruned/.test(m)).length, 1, `exactly one metric line: ${logsA} | ${logsB}`);
    // cancel prunes a closed set too (sync path: no log, still prunes)
    const doc2 = JSON.parse(readFileSync(file, "utf8"));
    doc2.sets.find((s) => s.id === stuck).cancelledAt = iso(T0 - 3 * 60 * MIN);
    writeFileSync(file, JSON.stringify(doc2, null, 2) + "\n");
    cancelWatch(live, "o", { home: sb.home, now: T0 + 10 * MIN });
    assert.equal(JSON.parse(readFileSync(file, "utf8")).sets.some((s) => s.id === stuck), false, "cancel mutation prunes a closed set");
  } finally {
    sb.cleanup();
  }
});

// ---- idea-883: a watch summary's verdict is read in code from the agent's own verdict line, never from prose/test counts ----

/** The w-d81540c8 shape: a review that opens with passing test counts and puts its FAIL verdict on the LAST line. */
const failLastReview = (hash) =>
  [
    `Reviewed commit \`${hash}\` on \`unit-bug-795-sweep\`.`,
    "### Verification",
    "- `node --test test/worktree-sweep-fetch.test.mjs` — **3/3 pass**",
    "- `node --test test/*worktree*.test.mjs` — **65/65 pass**",
    `- ${"Hard rule: Pass. ".repeat(30)}`,
    "### Findings",
    "- **[High]** fetch throttle is in-memory only.",
    "",
    `FAIL 1/0/3 ${hash}`,
  ].join("\n");

test("idea-883 itemVerdict: the agent's own verdict line, a FAIL anywhere wins, null without one", () => {
  const agent = (report, final) => ({ kind: "agent", ref: "r", state: "done", report, ...(final ? { final } : {}) });
  assert.equal(itemVerdict(agent(failLastReview("4c288c19"))), "FAIL 1/0/3 4c288c19", "trailing FAIL after passing counts");
  assert.equal(itemVerdict(agent("PASS 0/0/2 9aa9be4e\nbody\nFAIL 1/0/0 9aa9be4e")), "FAIL 1/0/0 9aa9be4e", "FAIL beats an earlier PASS");
  assert.equal(itemVerdict(agent("PASS 0/0/2 9aa9be4e — done", "body\nFAIL 0/1/0 9aa9be4e")), "FAIL 0/1/0 9aa9be4e", "a FAIL in the final wins over the report's PASS");
  assert.equal(itemVerdict(agent("**VERDICT: PASS 0/0/1 abcdef12**")), "PASS 0/0/1 abcdef12");
  assert.equal(itemVerdict(agent("tests 3/3 pass, 65/65 pass, all good")), null, "test counts are not a verdict");
  assert.equal(itemVerdict({ kind: "suite", ref: "", state: "done", report: "PASS 3/3 pass" }), null, "only agent items carry reviewer verdicts");
  // Review Low: an orphan-sweep report with no final still reads its verdict under the UNVERIFIED prefix.
  assert.equal(itemVerdict(agent("UNVERIFIED (digest failed): FAIL 1/0/3 4c288c19 reviewer=Review - Gemini: High")), "FAIL 1/0/3 4c288c19");
  assert.equal(itemVerdict(agent("UNVERIFIED (digest orphaned): PASS 0/0/1 9aa9be4e")), "PASS 0/0/1 9aa9be4e");
});

test("idea-3853 watch displays a typed PASS around FAIL prose in a review body", () => {
  const pass = "PASS 0/1/4 194f37cc0..9aa9be4e";
  const body = "### Findings\nFAIL is the expected result in the negative test.\nOne medium and four low findings.";
  const item = { kind: "agent", ref: "rv-3853", state: "done" };
  const done = { type: "done", ts: iso(T0 + 1000), agent: item.ref, text: "Review complete" };

  for (const report of [`${pass}\n${body}\n${pass}`, `${pass}\n${body}`, `${body}\nVERDICT: ${pass}`]) {
    assert.equal(itemVerdict({ ...item, report }), pass);
    assert.equal(itemVerdict({ ...item, report: done.text, final: report }), pass);

    const completion = classifyItem(item, { createdAt: iso(T0), stallMin: 5 }, {
      now: T0 + 2000,
      agents: new Map([[item.ref, { status: "idle", finalText: report }]]),
      reports: new Map([[item.ref, [done]]]),
    });
    assert.equal(itemVerdict({ ...item, ...completion }), pass, "self-reported completion keeps the final's typed PASS");
  }
});

test("idea-3853 watch keeps FAIL verdicts and preserves the untyped fallback", () => {
  const pass = "PASS 0/1/4 194f37cc0..9aa9be4e";
  const fail = "FAIL 1/1/4 194f37cc0..9aa9be4e";
  const untyped = "VERDICT: FAIL 1/1/4";
  const verdict = (report) => itemVerdict({ kind: "agent", ref: "rv-3853", state: "done", report });

  assert.equal(verdict("FAIL: tests are still red.\n### Findings"), "FAIL (untyped) FAIL: tests are still red.");
  assert.equal(verdict(`${pass}\n${fail}\n${pass}`), fail);
  assert.equal(verdict(`${pass}\n${untyped}\n${pass}`), `FAIL (untyped) ${untyped}`);
  assert.equal(verdict(`${pass}\nFAIL is the expected result in the negative test.\nCONTINUE: check another case`),
    "FAIL (untyped) FAIL is the expected result in the negative test.");
});

test("idea-2408 itemVerdict: a 4-count C/H/M/L line reads as the canonical 3-count tag (critical folds into high)", () => {
  const agent = (report) => ({ kind: "agent", ref: "r", state: "done", report });
  assert.equal(itemVerdict(agent("PASS 0/0/0/2 9c961780")), "PASS 0/0/2 9c961780");
  assert.equal(itemVerdict(agent("PASS 0/0/0/2 ea5e2799")), "PASS 0/0/2 ea5e2799");
  assert.equal(itemVerdict(agent("FAIL 0/1/1/2 abc1234")), "FAIL 1/1/2 abc1234");
  assert.equal(itemVerdict(agent("FAIL 2/1/0/3 abc1234")), "FAIL 3/0/3 abc1234");
  assert.equal(itemVerdict(agent("PASS 0/0/0/0/2 abc1234")), null, "5-count stays NO VERDICT");
  assert.equal(itemVerdict(agent("PASS 0/2 abc1234")), null, "2-count stays NO VERDICT");
});

test("idea-883 maskVerdictWords masks Title-case verdict words too; lowercase test counts stay", () => {
  assert.equal(maskVerdictWords("- w-3: Pass | Passed review; Fail, Failed, Fails; No verdict"), "- w-3: [verdict↑] | [verdict↑] review; [verdict↑], [verdict↑], [verdict↑]; [verdict↑]");
  assert.equal(maskVerdictWords("count: 3/3 pass, 65 passed, 0 failed, 1 fail"), "count: 3/3 pass, 65 passed, 0 failed, 1 fail");
  assert.equal(maskVerdictWords("Passport and Failover stay"), "Passport and Failover stay", "whole words only");
});

test("idea-883 completion ping: a FAIL on a long review's last line leads its item line and the head tally; no verdict reads NO VERDICT", async () => {
  const sb = sandbox();
  try {
    const { id } = addWatch({ owner: "lead-1", items: ["rv-1", "rv-2", "im-1"].map((ref) => ({ kind: "agent", ref })) }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = engineFor(sb);
    for (const ref of ["rv-1", "rv-2", "im-1"]) engine.onRunnerEvent(agentEv(ref, "idle"));
    engine.onLogEntry("vibesquad", doneEntry("rv-1", T0 + 1000, failLastReview("4c288c19")));
    engine.onLogEntry("vibesquad", doneEntry("rv-2", T0 + 1000, "PASS 0/0/2 9aa9be4e\nlooks good"));
    engine.onLogEntry("vibesquad", doneEntry("im-1", T0 + 1000, "Implemented it; 12/12 tests pass. Committed abc1234."));
    clock.t = T0 + 2000;
    await engine.tick();
    const text = engine.get(id).pings[0].text;
    assert.match(text, /^Watch \S+ complete: all 3 items done\. Verdicts: 1 FAIL, 1 PASS, 1 NO VERDICT\./);
    assert.match(text, /\n- agent rv-1: done — FAIL 1\/0\/3 4c288c19 — Reviewed commit/, "the FAIL leads, before the 400-char cap");
    assert.match(text, /\n- agent rv-2: done — PASS 0\/0\/2 9aa9be4e looks good/, "a report already opening with its tag is not double-tagged");
    assert.match(text, /\n- agent im-1: done — NO VERDICT — Implemented it/, "no verdict line: NO VERDICT, never PASS");
    assert.equal(delivered.length, 1);
  } finally {
    sb.cleanup?.();
  }
});

test("idea-883 verdictBlock / maskVerdictWords", () => {
  const set = {
    items: [
      { kind: "agent", ref: "rv-1", state: "done", report: failLastReview("4c288c19") },
      { kind: "agent", ref: "im-1", state: "done", report: "shipped, 3/3 pass" },
      { kind: "agent", ref: "wt-1", state: "waiting" },
      { kind: "suite", ref: "", state: "done", report: "PASS 10/10 pass, 0 fail" },
    ],
  };
  assert.equal(verdictBlock(set).split("\n").slice(1).join("\n"), "- agent rv-1: FAIL 1/0/3 4c288c19\n- agent im-1: NO VERDICT");
  assert.equal(verdictBlock({ items: [{ kind: "agent", ref: "x", state: "waiting" }] }), "");
  assert.equal(maskVerdictWords("rv-1: PASS | commit 4c288c19 | count: 3/3 pass; im-1 FAILED; NO-VERDICT"), "rv-1: [verdict↑] | commit 4c288c19 | count: 3/3 pass; im-1 [verdict↑]; [verdict↑]");
});

test(
  "idea-883 plugin repro (w-d81540c8): the Flash merge's guessed PASS never reaches the lead; the code-read FAIL does",
  withPluginEnv(async (sb) => {
    const refs = ["w-1", "w-2", "w-3", "w-4", "w-5", "w-6"];
    const agents = new Map([["lead-1", mk("lead-1", "lead")], ...refs.map((r) => [r, mk(r, "worker")])]);
    const now = Date.now();
    addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: refs.map((ref) => ({ kind: "agent", ref })) }, { home: sb.home, now: now - 1000 });
    const spawns = [];
    const h = await pluginHarness(sb, agents, {
      create: async (payload) => {
        spawns.push(payload);
        return { id: "flash-1", waitForFinish: async () => ({ status: "idle" }) };
      },
      // What rn-aa8e6664c934 actually wrote for the FAIL 1/0/3 review.
      timelineFor: (aid) => (aid === "flash-1" ? [{ item: { type: "assistant_message", text: "- w-3: PASS | commit 4c288c19 | count: 3/3 fetch, 65/65 worktree pass" } }] : []),
    });
    try {
      const text = (ref) => (ref === "w-3" ? failLastReview("4c288c19") : `PASS 0/0/1 ${"a".repeat(7)}${refs.indexOf(ref)}\n${longReport(ref)}`);
      writeLog(sb, refs.map((ref, i) => ({ ts: iso(now + i), agent: ref, lane: "vibesquad", type: "done", text: text(ref), refs: [] })));
      h.scanLogs(false);
      await h.watch.tick();
      await wait(250);
      await h.watch.tick();
      assert.equal(spawns.length, 1, "one Flash worker spawned");
      assert.match(spawns[0].prompt, /- agent w-3: done — FAIL 1\/0\/3 4c288c19 — /, "the merge input leads w-3's line with its FAIL");
      assert.match(spawns[0].prompt, /Do NOT write PASS, FAIL or any verdict word/);
      const toLead = h.sent.filter((s) => s.to === "lead-1");
      assert.equal(toLead.length, 1, JSON.stringify(h.sent));
      assert.match(toLead[0].text, /\n- agent w-3: FAIL 1\/0\/3 4c288c19\n/);
      assert.doesNotMatch(toLead[0].text, /PASS \| commit 4c288c19/);
      assert.match(toLead[0].text, /- w-3: \[verdict↑\] \| commit 4c288c19/);
    } finally {
      h.stop();
    }
  }),
);

const planTarget = `plan:${"a".repeat(64)}`;
const planFail = `FAIL 1/2/0 ${planTarget}`;
const planPass = `PASS 0/0/0 ${planTarget}`;

for (const source of ["live log", "missed log event", "latest turn", "plan PASS", "new prompt", "prior turn", "no report"]) {
  test(`idea-4252: plan review watch with ${source}`, async () => {
    const sb = sandbox();
    try {
      const ref = "rn-plan-review";
      const clock = { t: T0 };
      const okProv = { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false };
      const snap = {
        ...cleanSnapshot(ref),
        status: "idle", labels: { role: "worker", profile: "Review" },
        chainProvenance: okProv,
        lastPromptAt: iso(T0 - 3_000), lastProgressAt: iso(T0 - 1_000),
      };
      const { engine, delivered } = engineFor(sb, {
        clock, getAgent: async () => snap,
        lastMessage: async () => {
          if (source === "plan PASS" || source === "live log") return planPass;
          if (source === "latest turn" || source === "new prompt") return `${planFail}\n${planPass}`;
          return "";
        },
      });
      const { id } = addWatch({ owner: "lead-1", team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref }], stallMin: 1 }, { home: sb.home, now: T0 });
      const report = { ...doneEntry(ref, T0 - 500, `${planFail} reviewer=Review — Findings`), verdict: { reviewer: ref, line: planFail } };
      if (source === "new prompt") {
        snap.lastPromptAt = iso(T0);
        writeLog(sb, [report]);
      }
      if (source === "prior turn") {
        snap.lastPromptAt = iso(T0 - 100);
        snap.lastProgressAt = iso(T0 + 100);
        writeLog(sb, [report]);
      }
      if (source === "live log") engine.onLogEntry("vibesquad", report);
      if (source === "missed log event") writeLog(sb, [report]);
      await engine.tick();
      if (source === "live log" || source === "latest turn") assert.equal(engine.get(id).items[0].state, "done");
      clock.t += 2 * MIN;
      await engine.tick();
      await engine.tick();
      const item = engine.get(id).items[0];
      assert.equal(delivered.length, 1);
      if (source === "new prompt" || source === "prior turn" || source === "no report") {
        assert.equal(item.reason, "idle-no-report");
        assert.match(delivered[0].text, /idle-no-report/);
      } else {
        assert.equal(item.state, "done");
        assert.equal(itemVerdict(item), source === "plan PASS" ? planPass : planFail);
        assert.match(delivered[0].text, /complete/);
        assert.doesNotMatch(delivered[0].text, /idle-no-report/);
      }
    } finally {
      sb.cleanup();
    }
  });
}

test("idea-4252: the same late plan FAIL is covered; a different FAIL still wakes", async () => {
  const sb = sandbox();
  try {
    const ref = "rn-plan-review";
    const { engine, delivered, clock } = engineFor(sb, { getAgent: cleanSnapshot, lastMessage: async () => planFail });
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref }] }, { home: sb.home, now: clock.t });
    engine.onRunnerEvent(agentEv(ref, "running", { labels: { profile: "Review" } }));
    clock.t += 1_000;
    engine.onRunnerEvent(agentEv(ref, "idle", { labels: { profile: "Review" } }));
    await engine.tick();
    clock.t += 1_000;
    const same = doneEntry(ref, clock.t, `${planFail} reviewer=Review`);
    assert.deepEqual(engine.onLogEntry("vibesquad", same), [id]);
    assert.equal((await engine.holdingSets(same, [id])).length, 1);
    const changed = doneEntry(ref, clock.t, `FAIL 2/2/0 ${planTarget}`);
    assert.deepEqual(engine.onLogEntry("vibesquad", changed), []);
    await engine.tick();
    assert.equal(delivered.length, 1);
  } finally {
    sb.cleanup();
  }
});

// ---- idea-897: a delivered report must not read as idle-no-report when the turn events were missed ----

test("idea-897: an idle worker whose snapshot lastProgressAt is after the watch was armed counts its final message as the report (no turn events seen)", async () => {
  const sb = mkdtempSync(join(tmpdir(), "vs-watch-897-"));
  try {
    const clock = { t: Date.now() };
    const { id } = addWatch({ owner: "lead-1", team: "t", lane: "l", items: [{ kind: "agent", ref: "rn-w" }], stallMin: 30 }, { home: sb, now: clock.t });
    const snap = { id: "rn-w", status: "idle", lastProgressAt: new Date(clock.t - 60_000).toISOString() }; // last turn progress BEFORE arming
    const sent = [];
    const eng = createWatchEngine({ home: sb, now: () => clock.t, getAgent: async () => snap, lastMessage: async () => "PASS 0/0/0 abc1234 TOTAL 101 specs", deliver: (d) => { sent.push(d); return true; }, retryMs: 0 });
    await eng.tick();
    clock.t += 5 * 60_000;
    snap.lastProgressAt = new Date(clock.t).toISOString(); // the re-task ran and reported; no turn_started/turn_ended reached the engine
    clock.t += 61_000;
    await eng.tick();
    clock.t += 31 * 60_000;
    await eng.tick();
    const w = listWatches({ all: true }, { home: sb }).find((x) => x.id === id);
    assert.equal(w.items[0].state, "done", JSON.stringify(w.items[0]));
    assert.ok(!w.pings.some((p) => /idle-no-report/.test(p.text)), JSON.stringify(w.pings));
    eng.stop?.();
  } finally {
    rmSync(sb, { recursive: true, force: true });
  }
});

test("idea-897 review H2: a non-turn write (updatedAt moves, lastProgressAt does not) leaves an old final message as idle-no-report", async () => {
  const sb = mkdtempSync(join(tmpdir(), "vs-watch-897b-"));
  try {
    const clock = { t: Date.now() };
    const { id } = addWatch({ owner: "lead-1", team: "t", lane: "l", items: [{ kind: "agent", ref: "rn-w" }], stallMin: 30 }, { home: sb, now: clock.t });
    const snap = { id: "rn-w", status: "idle", lastProgressAt: new Date(clock.t - 60_000).toISOString(), updatedAt: new Date(clock.t - 60_000).toISOString() };
    const sent = [];
    const eng = createWatchEngine({ home: sb, now: () => clock.t, getAgent: async () => snap, lastMessage: async () => "OLD round report", deliver: (d) => { sent.push(d); return true; }, retryMs: 0 });
    await eng.tick();
    clock.t += 5 * 60_000;
    snap.updatedAt = new Date(clock.t).toISOString(); // a label/meta write, not a turn
    clock.t += 61_000;
    await eng.tick();
    clock.t += 31 * 60_000;
    await eng.tick();
    const w = listWatches({ all: true }, { home: sb }).find((x) => x.id === id);
    assert.notEqual(w.items[0].state, "done", JSON.stringify(w.items[0]));
    eng.stop?.();
  } finally {
    rmSync(sb, { recursive: true, force: true });
  }
});

test("idea-897 review M3: progress advancing past a cached finalText re-reads the timeline instead of delivering the old round's text", async () => {
  const sb = mkdtempSync(join(tmpdir(), "vs-watch-897c-"));
  try {
    const clock = { t: Date.now() };
    const { id } = addWatch({ owner: "lead-1", team: "t", lane: "l", items: [{ kind: "agent", ref: "rn-w" }], stallMin: 30 }, { home: sb, now: clock.t });
    const snap = { id: "rn-w", status: "idle", lastProgressAt: new Date(clock.t - 60_000).toISOString() };
    let msg = "ROUND1 report";
    const eng = createWatchEngine({ home: sb, now: () => clock.t, getAgent: async () => snap, lastMessage: async () => msg, deliver: () => true, retryMs: 0 });
    await eng.tick(); // caches ROUND1 as finalText (floor not met, so not done)
    clock.t += 5 * 60_000;
    msg = "ROUND2 report"; // new turn ran; turn_started/turn_ended never reached the engine
    snap.lastProgressAt = new Date(clock.t).toISOString();
    clock.t += 61_000;
    await eng.tick();
    const w = listWatches({ all: true }, { home: sb }).find((x) => x.id === id);
    assert.equal(w.items[0].state, "done", JSON.stringify(w.items[0]));
    assert.match(String(w.items[0].report ?? ""), /ROUND2/, JSON.stringify(w.items[0]));
    eng.stop?.();
  } finally {
    rmSync(sb, { recursive: true, force: true });
  }
});

test("idea-897 integration: a real idle agent read through RunnerBackend.fetchAgent carries lastProgressAt, and the engine counts the re-task report (meta writes do not)", async () => {
  const sb = mkdtempSync(join(tmpdir(), "vs-watch-897d-"));
  try {
    mkdirSync(join(sb, "agents"), { recursive: true });
    const logFile = join(sb, "agents", "rn-w.jsonl");
    const clock = { t: Date.now() };
    const ev = (seq, ts, type, extra = {}) => JSON.stringify({ seq, ts, type, ...extra }) + "\n";
    writeFileSync(logFile, ev(1, clock.t - 120_000, "input", { text: "go" }) + ev(2, clock.t - 60_000, "output", { text: "round1" }));
    const rec = { id: "rn-w", provider: "claude", status: "idle", cwd: sb, createdAt: clock.t - 120_000, updatedAt: clock.t - 60_000, lastSeq: 2, meta: {} };
    const backend = new RunnerBackend({ client: { home: sb, request: async () => ({ ...rec }) }, hooks: false });
    const { id } = addWatch({ owner: "lead-1", team: "t", lane: "l", items: [{ kind: "agent", ref: "rn-w" }], stallMin: 30 }, { home: sb, now: clock.t });
    let msg = "ROUND1 report";
    const eng = createWatchEngine({ home: sb, now: () => clock.t, getAgent: async (ref) => (await backend.fetchAgent(ref)).agent, lastMessage: async () => msg, deliver: () => true, retryMs: 0 });
    const first = (await backend.fetchAgent("rn-w")).agent;
    assert.ok(first.lastProgressAt, "idle agent read via fetchAgent exposes lastProgressAt");
    await eng.tick(); // caches ROUND1 (progress predates the watch)
    clock.t += 5 * 60_000;
    // a meta/label write moves updatedAt only: must not count as progress
    rec.updatedAt = clock.t; rec.lastSeq = 3;
    appendFileSync(logFile, ev(3, clock.t, "meta", { labels: { a: "b" } }));
    clock.t += 61_000;
    await eng.tick();
    assert.notEqual(listWatches({ all: true }, { home: sb }).find((x) => x.id === id).items[0].state, "done");
    // the re-task ran: real turn output lands in the log
    clock.t += 60_000;
    msg = "ROUND2 report";
    rec.updatedAt = clock.t; rec.lastSeq = 5;
    appendFileSync(logFile, ev(4, clock.t - 1000, "input", { text: "again" }) + ev(5, clock.t, "output", { text: "round2" }));
    await eng.tick();
    const w = listWatches({ all: true }, { home: sb }).find((x) => x.id === id);
    assert.equal(w.items[0].state, "done", JSON.stringify(w.items[0]));
    assert.match(String(w.items[0].report ?? ""), /ROUND2/, JSON.stringify(w.items[0]));
    eng.stop?.();
  } finally {
    rmSync(sb, { recursive: true, force: true });
  }
});

// ---- idea-942: an archived worker that finished with a final message is done, not STALLED (archived) ----

const A = (text, turnEnd = false) => ({ item: { type: "assistant_message", text }, turnEnd });
const U = { item: { type: "user_message", text: "go" } };
const TOOL = { item: { type: "tool_call", name: "bash" } };
const ERR = { item: { type: "error", message: "boom" } };

// The stub applies the same completedTurnText the production lastMessage uses for an archived worker (completedOnly).
async function archivedRun(entries, status = "idle") {
  const sb = mkdtempSync(join(tmpdir(), "vs-watch-942-"));
  try {
    const clock = { t: Date.now() };
    const { id } = addWatch({ owner: "lead-1", team: "t", lane: "l", items: [{ kind: "agent", ref: "rn-w" }], stallMin: 30 }, { home: sb, now: clock.t });
    const snap = { id: "rn-w", status, archivedAt: new Date(clock.t).toISOString(), lastProgressAt: new Date(clock.t + 1000).toISOString() };
    const eng = createWatchEngine({ home: sb, now: () => clock.t, getAgent: async () => snap, lastMessage: async (_ref, o) => (o?.completedOnly ? completedTurnText(entries) : "NOT-COMPLETED-ONLY"), deliver: () => true, retryMs: 0 });
    await eng.tick();
    clock.t += 61_000;
    await eng.tick();
    const w = listWatches({ all: true }, { home: sb }).find((x) => x.id === id);
    eng.stop?.();
    return { item: w.items[0], pings: w.pings };
  } finally {
    rmSync(sb, { recursive: true, force: true });
  }
}

test("idea-942: an archived idle worker whose last turn completed (turn_done) is done and carries the final message", async () => {
  const r = await archivedRun([U, A("PASS 0/0/0 abc1234 TOTAL 5 specs", true)]);
  assert.equal(r.item.state, "done", JSON.stringify(r.item));
  assert.ok(!r.pings.some((p) => /STALLED|archived/.test(p.text)), JSON.stringify(r.pings));
  assert.match(JSON.stringify(r.pings), /PASS 0\/0\/0 abc1234/);
});

test("idea-942: an archived worker with no final message still stalls as archived", async () => {
  const r = await archivedRun([U]);
  assert.equal(r.item.state, "stalled", JSON.stringify(r.item));
  assert.equal(r.item.reason, "archived");
});

test("idea-942: archived mid-turn (intermediate assistant message, no turn_done) stays stalled archived", async () => {
  for (const entries of [[U, A("Let me look at the code")], [U, A("Let me look", false), TOOL]]) {
    const r = await archivedRun(entries);
    assert.equal(r.item.state, "stalled", JSON.stringify(r.item));
    assert.equal(r.item.reason, "archived");
  }
});

test("idea-942: output followed by status lost is an ownership boundary, not a completed archived turn", async () => {
  const entries = toTimeline([
    { seq: 0, ts: 1, type: "input", text: "go" },
    { seq: 1, ts: 2, type: "output", text: "Working on it" },
    { seq: 2, ts: 3, type: "status", status: "lost" },
  ]);
  const r = await archivedRun(entries);
  assert.equal(r.item.state, "stalled", JSON.stringify(r.item));
  assert.equal(r.item.reason, "archived");
  assert.equal(entries.at(-1).ownerBoundary, true);
  assert.equal(entries.at(-1).turnEnd, undefined);
});

test("idea-942: closed (killed mid-turn) and archived is stalled, not done, with or without an intermediate message", async () => {
  for (const entries of [[U, A("partial plan"), TOOL], [U]]) {
    const r = await archivedRun(entries, "closed");
    assert.equal(r.item.state, "stalled", JSON.stringify(r.item));
    assert.notEqual(r.item.state, "done");
  }
});

test("idea-942: crashed-then-archived (error entry, status closed) never reads as done, even after a reply", async () => {
  for (const entries of [[U, ERR], [U, A("reply before the crash", true), U, ERR], [U, A("half a reply"), ERR]]) {
    const r = await archivedRun(entries, "closed");
    assert.equal(r.item.state, "stalled", JSON.stringify(r.item));
  }
  assert.equal(completedTurnText([U, A("done", true)]), "done");
  assert.equal(completedTurnText([U, A("done", true), U, A("new turn, mid")]), "", "a newer unfinished turn is not the final message");
});

test("idea-942: a completed turn on a closed+archived worker is done (the archive killed an already-finished session)", async () => {
  const r = await archivedRun([U, A("PASS 0/0/0 deadbee", true)], "closed");
  assert.equal(r.item.state, "done", JSON.stringify(r.item));
});

// ---- idea-1083: archived worker whose last-seen status is stale "running" (remove event, no fresh snapshot) ----

test("idea-1083: archived worker with a stale running status and a completed final report is done with the report", async () => {
  const r = await archivedRun([U, A("PASS 0/0/3 abc1234 TOTAL 9 specs", true)], "running");
  assert.equal(r.item.state, "done", JSON.stringify(r.item));
  assert.match(JSON.stringify(r.pings), /PASS 0\/0\/3 abc1234/);
});

test("idea-1083: archived worker with a stale running status and NO completed report still stalls as archived", async () => {
  for (const entries of [[U], [U, A("working on it"), TOOL]]) {
    const r = await archivedRun(entries, "running");
    assert.equal(r.item.state, "stalled", JSON.stringify(r.item));
    assert.equal(r.item.reason, "archived");
  }
});

test("idea-1091: archived mid-second-turn with a stale running status does not reuse the prior turn's report", async () => {
  const r = await archivedRun([U, A("old report", true), U, A("mid")], "running");
  assert.equal(r.item.state, "stalled", JSON.stringify(r.item));
  assert.equal(r.item.reason, "archived");
});

test("idea-1093: a remove event inside SNAP_REFRESH_MS of an idle final-read still reads the completed report (finalChecked reset)", async () => {
  const sb = mkdtempSync(join(tmpdir(), "vs-watch-1093-"));
  try {
    const clock = { t: Date.now() };
    const { id } = addWatch({ owner: "lead-1", team: "t", lane: "l", items: [{ kind: "agent", ref: "rn-w" }], stallMin: 30 }, { home: sb, now: clock.t });
    const snap = { id: "rn-w", status: "idle", lastProgressAt: new Date(clock.t + 1000).toISOString() };
    const reads = [];
    const eng = createWatchEngine({ home: sb, now: () => clock.t, getAgent: async () => snap, lastMessage: async (_ref, o) => { reads.push(!!o?.completedOnly); return o?.completedOnly ? completedTurnText([U, A("PASS 0/0/0 abc1234 TOTAL 5 specs", true)]) : ""; }, deliver: () => true, retryMs: 0 });
    await eng.tick(); // idle: the plain final read runs (finalChecked = now) and finds nothing
    assert.deepEqual(reads, [false], "the idle tick did the throttled plain read");
    clock.t += 5_000; // well inside SNAP_REFRESH_MS
    eng.onRunnerEvent({ kind: "remove", agentId: "rn-w" });
    await eng.tick();
    const w = listWatches({ all: true }, { home: sb }).find((x) => x.id === id);
    eng.stop?.();
    assert.deepEqual(reads, [false, true], "the archive read was not throttled by the earlier idle read");
    assert.equal(w.items[0].state, "done", JSON.stringify(w.items[0]));
    assert.match(JSON.stringify(w.pings), /PASS 0\/0\/0 abc1234/);
  } finally {
    rmSync(sb, { recursive: true, force: true });
  }
});

// ---- idea-1126: non-reviewer roles show `done (impl)` instead of NO VERDICT ----

test("idea-1126 agentVerdictRole: classifies implementers, reviewers/pre-check, and unknown roles fail-safe", () => {
  for (const a of [
    { labels: { role: "worker", profile: "Implement" } },
    { labels: { role: "worker", profile: "Implement - Sonnet" } },
    { labels: { role: "worker", profile: "Implement - Gemini (trial)" } },
    { labels: { role: "worker", profile: "Planner" } },
    { labels: { role: "worker", profile: "Planner - Sonnet" } },
    { labels: { role: "worker", profile: "Work Order - DSP" } },
    { labels: { role: "worker", profile: "Art Director" } },
    { labels: { role: "implement" } },
    { labels: { role: "planner" } },
  ]) {
    assert.equal(agentVerdictRole(a), "impl", JSON.stringify(a));
  }
  for (const a of [
    { labels: { role: "worker", profile: "Review" } },
    { labels: { role: "worker", profile: "Review - Gemini" } },
    { labels: { role: "worker", profile: "Review - Sonnet" } },
    { labels: { role: "worker", profile: "UX Review" } },
    { labels: { role: "worker", profile: "UX Reviewer - Opus" } },
    { profile: "UX Review", title: "UX pass" },
    { profile: "UX Reviewer - Opus", title: "UX pass" },
    { labels: { role: "ux-review" } },
    { labels: { role: "worker", profile: "Pre-check" } },
    { labels: { role: "worker", profile: "Pre-check - Flash" } },
    { labels: { role: "worker", profile: "Check - Haiku" } },
    { labels: { role: "worker", profile: "Audit - DSF" } },
    { labels: { role: "review" } },
    { labels: { role: "pre-check" } },
    { labels: { role: "worker" }, title: "Review - Gemini" },
    { labels: { role: "worker", profile: "Implement" }, title: "Bug7 · review 1126" },
    { labels: { role: "worker", profile: "Planner" }, title: "re-review 1126" },
    { labels: { role: "worker", profile: "Implement" }, title: "audit of X" },
    { labels: { role: "implement" }, title: "Pre-check 1126" },
  ]) {
    assert.equal(agentVerdictRole(a), "review", JSON.stringify(a));
  }
  for (const a of [
    null,
    {},
    { labels: { role: "worker" } },
    { labels: { role: "worker", profile: "CustomUnknown" } },
  ]) {
    assert.equal(agentVerdictRole(a), null, JSON.stringify(a));
  }
});

test("idea-1126 completion ping: sole implementer reads done (impl) with no Verdicts tally", async () => {
  const sb = sandbox();
  try {
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "im-1" }] }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = engineFor(sb);
    engine.onRunnerEvent(agentEv("im-1", "idle", { labels: { role: "worker", profile: "Implement - Gemini (trial)" } }));
    engine.onLogEntry("vibesquad", doneEntry("im-1", T0 + 1000, "### Summary of Changes\nFixed it."));
    clock.t = T0 + 2000;
    await engine.tick();
    const text = engine.get(id).pings[0].text;
    assert.match(text, /^Watch \S+ complete: all 1 item done\.\n/, "no Verdicts: line when only impls finished");
    assert.doesNotMatch(text, /NO VERDICT/);
    assert.match(text, /\n- agent im-1: done \(impl\) — ### Summary of Changes/);
    assert.equal(delivered.length, 1);
  } finally {
    sb.cleanup?.();
  }
});

test("idea-1126 completion ping: mixed roles keep NO VERDICT for reviewers, pre-check, and unknown; omit impls from verdict tally", async () => {
  const sb = sandbox();
  try {
    const refs = ["im-1", "pl-1", "rv-pass", "rv-none", "pc-none", "uk-none"];
    const { id } = addWatch({ owner: "lead-1", items: refs.map((ref) => ({ kind: "agent", ref })) }, { home: sb.home, now: T0 });
    const { engine, clock } = engineFor(sb);
    const okProv = { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false };
    engine.onRunnerEvent(agentEv("im-1", "idle", { labels: { role: "worker", profile: "Implement" } }));
    engine.onRunnerEvent(agentEv("pl-1", "idle", { labels: { role: "worker", profile: "Planner - Sonnet" } }));
    engine.onRunnerEvent(agentEv("rv-pass", "idle", { labels: { role: "worker", profile: "Review - Gemini" }, chainProvenance: okProv }));
    engine.onRunnerEvent(agentEv("rv-none", "idle", { labels: { role: "worker", profile: "Review - Sonnet" } }));
    engine.onRunnerEvent(agentEv("pc-none", "idle", { labels: { role: "worker", profile: "Pre-check - Flash" } }));
    engine.onRunnerEvent(agentEv("uk-none", "idle")); // unknown profile: fail safe
    engine.onLogEntry("vibesquad", doneEntry("im-1", T0 + 1000, "Implemented M1; 5/5 tests pass."));
    engine.onLogEntry("vibesquad", doneEntry("pl-1", T0 + 1000, "Wrote docs/PLAN.md."));
    engine.onLogEntry("vibesquad", doneEntry("rv-pass", T0 + 1000, "PASS 0/0/1 abcdef12\nClean."));
    engine.onLogEntry("vibesquad", doneEntry("rv-none", T0 + 1000, "Looks good to me."));
    engine.onLogEntry("vibesquad", doneEntry("pc-none", T0 + 1000, "Checked diff, all fine."));
    engine.onLogEntry("vibesquad", doneEntry("uk-none", T0 + 1000, "Finished task."));
    clock.t = T0 + 2000;
    await engine.tick();
    const text = engine.get(id).pings[0].text;
    assert.match(text, /^Watch \S+ complete: all 6 items done\. Verdicts: 1 PASS, 3 NO VERDICT\./, "impl + planner excluded from verdict tally");
    assert.match(text, /\n- agent im-1: done \(impl\) — Implemented M1/);
    assert.match(text, /\n- agent pl-1: done \(impl\) — Wrote docs\/PLAN\.md/);
    assert.match(text, /\n- agent rv-pass: done — PASS 0\/0\/1 abcdef12 Clean\./);
    assert.match(text, /\n- agent rv-none: done — NO VERDICT — Looks good to me\./);
    assert.match(text, /\n- agent pc-none: done — NO VERDICT — Checked diff, all fine\./);
    assert.match(text, /\n- agent uk-none: done — NO VERDICT — Finished task\./);
  } finally {
    sb.cleanup?.();
  }
});

test("idea-1126 verdictBlock: impl shows done (impl); reviewer and unknown show NO VERDICT; explicit verdict still wins", () => {
  const set = {
    items: [
      { kind: "agent", ref: "im-1", state: "done", agentRole: "impl", report: "Implemented feature" },
      { kind: "agent", ref: "im-v", state: "done", agentRole: "impl", report: "PASS 0/0/0 deadbeef" },
      { kind: "agent", ref: "rv-1", state: "done", agentRole: "review", report: "No verdict line here" },
      { kind: "agent", ref: "uk-1", state: "done", report: "No role known" },
    ],
  };
  assert.equal(
    verdictBlock(set).split("\n").slice(1).join("\n"),
    "- agent im-1: done (impl)\n- agent im-v: PASS 0/0/0 deadbeef\n- agent rv-1: NO VERDICT\n- agent uk-1: NO VERDICT",
  );
});

test("idea-1126 stepSet: agentRole re-resolves each observation (null clears stale impl; missing record keeps it)", () => {
  const item = { kind: "agent", ref: "a1", state: "done", agentRole: "impl" };
  const set = { id: "w1", items: [item], stallMin: 15, createdAt: new Date(0).toISOString() };
  const run = (agent) => { delete set.firedAt; stepSet(set, { now: 1000, agents: new Map(agent ? [["a1", agent]] : []) }); };
  run(undefined);
  assert.equal(item.agentRole, "impl");
  run({ id: "a1", labels: { role: "worker" } });
  assert.equal(item.agentRole, undefined);
  run({ id: "a1", labels: { role: "worker", profile: "Implement" } });
  assert.equal(item.agentRole, "impl");
});

// ---- idea-2860: an archived agent with an existing done digest is done, not STALLED (archived) ----

async function archivedLogRun(logEntries, finalMsg = "closing report") {
  const sb = mkdtempSync(join(tmpdir(), "vs-watch-2860-"));
  try {
    const clock = { t: Date.now() };
    mkdirSync(join(sb, "teams", "t"), { recursive: true });
    // The digest was filed BEFORE the watch was armed (and after the reviewer's last turn).
    writeFileSync(join(sb, "teams", "t", "log.jsonl"), logEntries.map((e) => JSON.stringify({ ts: new Date(clock.t - 60_000).toISOString(), ...e })).join("\n") + "\n");
    const { id } = addWatch({ owner: "lead-1", team: "t", lane: "l", items: [{ kind: "agent", ref: "rn-rev" }], stallMin: 30 }, { home: sb, now: clock.t });
    const snap = { id: "rn-rev", status: "closed", archivedAt: new Date(clock.t).toISOString() };
    const eng = createWatchEngine({ home: sb, now: () => clock.t, getAgent: async () => snap, lastMessage: async () => finalMsg, deliver: () => true, retryMs: 0 });
    await eng.tick();
    clock.t += 61_000;
    await eng.tick();
    const w = listWatches({ all: true }, { home: sb }).find((x) => x.id === id);
    eng.stop?.();
    return { item: w.items[0], pings: w.pings };
  } finally {
    rmSync(sb, { recursive: true, force: true });
  }
}

test("idea-2860: an archived reviewer whose done digest predates the watch is done with that verdict", async () => {
  const r = await archivedLogRun([{ type: "done", agent: "rn-rev", text: "PASS 0/1/3 abc1234" }], "PASS 0/1/3 abc1234");
  assert.equal(r.item.state, "done", JSON.stringify(r.item));
  assert.ok(!r.pings.some((p) => /STALLED|stalled/.test(p.text)), JSON.stringify(r.pings));
  assert.match(JSON.stringify(r.pings), /PASS 0\/1\/3/);
});

test("idea-2860: an archived agent with no digest anywhere is still reported stalled (archived)", async () => {
  const r = await archivedLogRun([{ type: "done", agent: "rn-other", text: "PASS 0/0/0 zzz" }], "");
  assert.equal(r.item.state, "stalled", JSON.stringify(r.item));
  assert.equal(r.item.reason, "archived");
});

test("idea-2860 review H1: a previous turn's digest does not finish an archive whose last turn never completed", async () => {
  // completedOnly lastMessage returns "" when the archive died mid-turn (tool call after the last message).
  const r = await archivedLogRun([{ type: "done", agent: "rn-rev", text: "PASS 0/1/3 oldturn" }], "");
  assert.equal(r.item.state, "stalled", JSON.stringify(r.item));
  assert.equal(r.item.reason, "archived");
});

test("idea-2860 review2: with two completed turns, the archive's last reply wins over an older turn's digest", async () => {
  // Turn 1 filed a PASS digest before the watch; turn 2 completed with FAIL and no digest. turnStartedAt is unknown.
  const r = await archivedLogRun([{ type: "done", agent: "rn-rev", text: "PASS 0/0/0 turn1" }], "FAIL 0/1/0/0 turn2");
  assert.equal(r.item.state, "done", JSON.stringify(r.item));
  const all = JSON.stringify(r.pings);
  assert.match(all, /FAIL 0\/1\/0\/0/);
  assert.doesNotMatch(all, /PASS 0\/0\/0 turn1/);
});

// ---- idea-3046: watch pings wake one-chat pilot leads while classic log wakes stay paused and Squad sleep still holds ----

test(
  "idea-3046: watch ping wakes idle lead in a one-chat lane (classic log wakes stay paused; Squad sleep still holds)",
  withPluginEnv(async (sb) => {
    const teamsFile = join(sb.home, "teams.json");
    const writeTeams = (folder) =>
      writeFileSync(
        teamsFile,
        JSON.stringify({
          folders: [{ name: "Sleep", asleep: true }],
          teams: [
            {
              id: "vibesquad",
              name: "VibeSquad",
              ...(folder ? { folder } : {}),
              lanes: [{ id: "model-agnostic-ops", name: "Mod", controller: "one-chat", paths: ["VibeSquad"] }],
              paths: ["VibeSquad"],
            },
          ],
        }),
        "utf8",
      );
    writeTeams(undefined);

    const clock = { t: Date.now() };
    const lead = mk("mod-lead", "lead", "model-agnostic-ops");
    const w1 = { ...mk("w-1", "worker", "model-agnostic-ops"), status: "closed", archivedAt: new Date(clock.t + 1000).toISOString() };
    const w2 = { ...mk("w-2", "worker", "model-agnostic-ops"), status: "closed", archivedAt: new Date(clock.t + 1000).toISOString() };
    const agents = new Map([["mod-lead", lead], ["w-1", w1], ["w-2", w2]]);
    const h = await pluginHarness(sb, agents, {
      watchSets: { now: () => clock.t },
      timelineFor: (id) =>
        id === "w-1"
          ? [{ item: { type: "assistant_message", text: "FAIL 1/0/0 deadbeef" }, turnEnd: true }]
          : id === "w-2"
            ? [{ item: { type: "assistant_message", text: "PASS 0/0/0 cafebabe" }, turnEnd: true }]
            : [],
    });
    try {
      // 1) Armed watch in a one-chat lane: workers finish & archive -> ping must wake the one-chat lead.
      const { id: watchId } = addWatch(
        { owner: "mod-lead", team: "vibesquad", lane: "model-agnostic-ops", items: [{ kind: "agent", ref: "w-1" }, { kind: "agent", ref: "w-2" }] },
        { home: sb.home, now: clock.t },
      );
      clock.t += 2000;
      await h.watch.tick();
      await wait(120);
      assert.equal(h.sent.length, 1, `expected watch ping to wake one-chat lead, got: ${JSON.stringify(h.sent)}`);
      assert.equal(h.sent[0].to, "mod-lead");
      assert.match(h.sent[0].text, new RegExp(`Watch ${watchId} complete`));
      const fired = listWatches({ all: true }, { home: sb.home }).find((x) => x.id === watchId);
      assert.ok(fired?.pings?.[0]?.attemptedAt, "attemptedAt must be persisted");
      assert.ok(fired?.pings?.[0]?.deliveredAt, "deliveredAt must be persisted");

      // 2) Classic non-owner log wake in the same one-chat lane remains paused.
      mkdirSync(join(sb.home, "teams", "vibesquad"), { recursive: true });
      appendFileSync(
        join(sb.home, "teams", "vibesquad", "log.jsonl"),
        JSON.stringify({ ts: new Date(clock.t + 1000).toISOString(), agent: "w-unwatched", lane: "model-agnostic-ops", type: "done", text: "PASS: unwatched", refs: [] }) + "\n",
      );
      h.scanLogs(false);
      await wait(120);
      assert.equal(h.sent.length, 1, "classic log wake must stay paused in one-chat lane");

      // 3) When the Squad is genuinely asleep (Sleep folder), a new watch ping is held without attemptedAt until wake.
      writeTeams("Sleep");
      const w3 = { ...mk("w-3", "worker", "model-agnostic-ops"), status: "closed", archivedAt: new Date(clock.t + 3000).toISOString() };
      agents.set("w-3", w3);
      const { id: asleepWatchId } = addWatch(
        { owner: "mod-lead", team: "vibesquad", lane: "model-agnostic-ops", items: [{ kind: "agent", ref: "w-3" }] },
        { home: sb.home, now: clock.t + 2000 },
      );
      clock.t += 5000;
      await h.watch.tick();
      await wait(120);
      assert.equal(h.sent.length, 1, "asleep Squad must still hold watch ping");
      const held = listWatches({ all: true }, { home: sb.home }).find((x) => x.id === asleepWatchId);
      assert.ok(!held?.pings?.[0]?.attemptedAt, "asleep Squad ping must stay unattempted");

      // Wake the Squad -> held ping delivers once.
      writeTeams(undefined);
      clock.t += 5000;
      await h.watch.tick();
      await wait(120);
      assert.equal(h.sent.length, 2, `woken Squad must deliver held watch ping, got: ${JSON.stringify(h.sent)}`);
      assert.match(h.sent[1].text, new RegExp(`Watch ${asleepWatchId}`));
    } finally {
      h.stop();
    }
  }),
);

// ---- idea-3047: long (>1500 char) watch pings in one-chat lanes fall back to verdict-first truncated raw text ----

test(
  "idea-3047: long (>1500 char) watch ping in a one-chat lane skips Flash digest spawn and wakes lead with verdict-first truncated fallback",
  withPluginEnv(async (sb) => {
    const teamsFile = join(sb.home, "teams.json");
    const writeTeams = (folder) =>
      writeFileSync(
        teamsFile,
        JSON.stringify({
          folders: [{ name: "Sleep", asleep: true }],
          teams: [
            {
              id: "vibesquad",
              name: "VibeSquad",
              ...(folder ? { folder } : {}),
              lanes: [{ id: "model-agnostic-ops", name: "Mod", controller: "one-chat", paths: ["VibeSquad"] }],
              paths: ["VibeSquad"],
            },
          ],
        }),
        "utf8",
      );
    writeTeams(undefined);

    const clock = { t: Date.now() };
    const lead = mk("mod-lead", "lead", "model-agnostic-ops");
    const refs = ["w-1", "w-2", "w-3", "w-4", "w-5", "w-6"];
    const agents = new Map([["mod-lead", lead]]);
    for (const ref of refs) {
      agents.set(ref, { ...mk(ref, "worker", "model-agnostic-ops"), status: "closed", archivedAt: new Date(clock.t + 1000).toISOString() });
    }
    let digestSpawns = 0;
    const h = await pluginHarness(sb, agents, {
      watchSets: { now: () => clock.t },
      create: async () => {
        digestSpawns++;
        return { id: "unexpected-digest" };
      },
      timelineFor: (id) => {
        if (id === "w-1") return [{ item: { type: "assistant_message", text: `FAIL 1/0/0 deadbeef\n${"detail ".repeat(60)}` }, turnEnd: true }];
        if (id === "w-2") return [{ item: { type: "assistant_message", text: `PASS 0/0/0 cafebabe\n${"detail ".repeat(60)}` }, turnEnd: true }];
        if (refs.includes(id) || id.startsWith("asleep-")) {
          return [{ item: { type: "assistant_message", text: `PASS 0/0/0 12345678\n${"detail ".repeat(60)}` }, turnEnd: true }];
        }
        return [];
      },
    });
    try {
      // 1) Long (>1500 char) watch ping in an awake one-chat lane: must NOT stall on digest pause, must NOT spawn Flash digest,
      //    and must wake the lead with the verdict-first truncated raw fallback.
      const { id: watchId } = addWatch(
        { owner: "mod-lead", team: "vibesquad", lane: "model-agnostic-ops", items: refs.map((ref) => ({ kind: "agent", ref })) },
        { home: sb.home, now: clock.t },
      );
      clock.t += 2000;
      await h.watch.tick();
      await wait(120);
      const fired = listWatches({ all: true }, { home: sb.home }).find((x) => x.id === watchId);
      assert.ok((fired?.pings?.[0]?.text?.length ?? 0) > DIGEST_MERGE_MAX, `expected ping > ${DIGEST_MERGE_MAX} chars`);
      assert.equal(digestSpawns, 0, "one-chat lane must not spawn a Flash digest worker");
      assert.ok(!fired?.digestSpawnedAt, "digestSpawnedAt must remain unset");
      assert.equal(h.sent.length, 1, `expected truncated fallback watch ping to wake one-chat lead, got: ${JSON.stringify(h.sent)}`);
      assert.equal(h.sent[0].to, "mod-lead");
      assert.match(h.sent[0].text, /^Verdicts \(read in code/, "verdict block must lead the fallback (idea-883)");
      assert.match(h.sent[0].text, /- agent w-1: FAIL 1\/0\/0 deadbeef/);
      assert.match(h.sent[0].text, /- agent w-2: PASS 0\/0\/0 cafebabe/);
      assert.match(h.sent[0].text, /\(\+\d+ chars, see vs log\)/, "fallback must include truncation note");
      assert.ok(fired?.pings?.[0]?.attemptedAt, "attemptedAt must be persisted");
      assert.ok(fired?.pings?.[0]?.deliveredAt, "deliveredAt must be persisted");

      // Re-tick must not re-deliver or spawn digest.
      clock.t += 60_000;
      await h.watch.tick();
      await wait(80);
      assert.equal(h.sent.length, 1);
      assert.equal(digestSpawns, 0);

      // 2) When the Squad is genuinely asleep (Sleep folder), a >1500 char watch ping is held unattempted until wake.
      writeTeams("Sleep");
      const asleepRefs = ["asleep-1", "asleep-2", "asleep-3", "asleep-4", "asleep-5", "asleep-6"];
      for (const ref of asleepRefs) {
        agents.set(ref, { ...mk(ref, "worker", "model-agnostic-ops"), status: "closed", archivedAt: new Date(clock.t + 1000).toISOString() });
      }
      const { id: asleepWatchId } = addWatch(
        { owner: "mod-lead", team: "vibesquad", lane: "model-agnostic-ops", items: asleepRefs.map((ref) => ({ kind: "agent", ref })) },
        { home: sb.home, now: clock.t },
      );
      clock.t += 2000;
      await h.watch.tick();
      await wait(120);
      assert.equal(h.sent.length, 1, "asleep Squad must hold >1500 char watch ping");
      assert.equal(digestSpawns, 0);
      const held = listWatches({ all: true }, { home: sb.home }).find((x) => x.id === asleepWatchId);
      assert.ok((held?.pings?.[0]?.text?.length ?? 0) > DIGEST_MERGE_MAX);
      assert.ok(!held?.pings?.[0]?.attemptedAt, "asleep Squad ping must stay unattempted");

      // Wake the Squad -> held long ping delivers once via truncated fallback.
      writeTeams(undefined);
      clock.t += 5000;
      await h.watch.tick();
      await wait(120);
      assert.equal(h.sent.length, 2, "woken Squad must deliver held long watch ping");
      assert.equal(digestSpawns, 0);
      assert.match(h.sent[1].text, /^Verdicts \(read in code/);
      assert.match(h.sent[1].text, new RegExp(`Watch ${asleepWatchId} complete`));
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-3047 L1: watch ping queued in pendingWake while one-chat lead is mid-turn drops unattempted if Squad sleeps, then redelivers on wake",
  withPluginEnv(async (sb) => {
    const teamsFile = join(sb.home, "teams.json");
    const writeTeams = (folder) =>
      writeFileSync(
        teamsFile,
        JSON.stringify({
          folders: [{ name: "Sleep", asleep: true }],
          teams: [
            {
              id: "vibesquad",
              name: "VibeSquad",
              ...(folder ? { folder } : {}),
              lanes: [{ id: "model-agnostic-ops", name: "Mod", controller: "one-chat", paths: ["VibeSquad"] }],
              paths: ["VibeSquad"],
            },
          ],
        }),
        "utf8",
      );
    writeTeams(undefined);

    const clock = { t: Date.now() };
    const lead = { ...mk("mod-lead", "lead", "model-agnostic-ops"), status: "running" };
    const w1 = { ...mk("w-1", "worker", "model-agnostic-ops"), status: "closed", archivedAt: new Date(clock.t + 1000).toISOString() };
    const agents = new Map([["mod-lead", lead], ["w-1", w1]]);
    const h = await pluginHarness(sb, agents, {
      watchSets: { now: () => clock.t },
      timelineFor: (id) => (id === "w-1" ? [{ item: { type: "assistant_message", text: "PASS 0/0/0 deadbeef" }, turnEnd: true }] : []),
    });
    try {
      const { id: watchId } = addWatch(
        { owner: "mod-lead", team: "vibesquad", lane: "model-agnostic-ops", items: [{ kind: "agent", ref: "w-1" }] },
        { home: sb.home, now: clock.t },
      );
      // 1) Watch fires while lead is mid-turn: queued in pendingWake, not sent yet, not attempted.
      clock.t += 2000;
      await h.watch.tick();
      await wait(100);
      assert.equal(h.sent.length, 0, "mid-turn lead holds watch ping in pendingWake");
      assert.ok(!listWatches({ all: true }, { home: sb.home }).find((x) => x.id === watchId)?.pings?.[0]?.attemptedAt);

      // 2) Squad goes to sleep before lead finishes turn; turn_ended triggers flushWake -> drops queued ping without markAttempted.
      writeTeams("Sleep");
      lead.status = "idle";
      await h.emit("agent.turn_ended", { agent: lead, turnId: "t-1", outcome: { kind: "completed" } });
      await wait(120);
      assert.equal(h.sent.length, 0, "asleep Squad must not deliver mid-turn queued watch ping");
      assert.ok(!listWatches({ all: true }, { home: sb.home }).find((x) => x.id === watchId)?.pings?.[0]?.attemptedAt, "dropped ping must stay unattempted");

      // 3) Squad wakes -> pendingWake is empty (another turn_ended alone sends nothing), and watch.tick() re-offers and delivers once.
      writeTeams(undefined);
      await h.emit("agent.turn_ended", { agent: lead, turnId: "t-2", outcome: { kind: "completed" } });
      await wait(80);
      assert.equal(h.sent.length, 0, "dropped pendingWake entry must already be cleared before watch.tick()");
      clock.t += 5000;
      await h.watch.tick();
      await wait(120);
      assert.equal(h.sent.length, 1, "woken Squad must redeliver dropped watch ping");
      assert.match(h.sent[0].text, new RegExp(`Watch ${watchId} complete`));
      const done = listWatches({ all: true }, { home: sb.home }).find((x) => x.id === watchId);
      assert.ok(done?.pings?.[0]?.attemptedAt, "attemptedAt must be persisted after redelivery");
      assert.ok(done?.pings?.[0]?.deliveredAt, "deliveredAt must be persisted after redelivery");
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-3047 H1: mid-turn raw fallback in one-chat keeps raw path across classic switch retry and wakes lead exactly once",
  withPluginEnv(async (sb) => {
    const teamsFile = join(sb.home, "teams.json");
    const writeTeams = (controller) =>
      writeFileSync(
        teamsFile,
        JSON.stringify({
          teams: [
            {
              id: "vibesquad",
              name: "VibeSquad",
              lanes: [{ id: "model-agnostic-ops", name: "Mod", controller, paths: ["VibeSquad"] }],
              paths: ["VibeSquad"],
            },
          ],
        }),
        "utf8",
      );
    writeTeams("one-chat");

    const clock = { t: Date.now() };
    const lead = { ...mk("mod-lead", "lead", "model-agnostic-ops"), status: "running" };
    const refs = ["w-1", "w-2", "w-3", "w-4", "w-5", "w-6"];
    const agents = new Map([["mod-lead", lead]]);
    for (const ref of refs) {
      agents.set(ref, { ...mk(ref, "worker", "model-agnostic-ops"), status: "closed", archivedAt: new Date(clock.t + 1000).toISOString() });
    }
    let digestSpawns = 0;
    const h = await pluginHarness(sb, agents, {
      watchSets: { now: () => clock.t },
      create: async () => {
        digestSpawns++;
        return {
          id: "unexpected-digest",
          waitForFinish: async () => {
            await wait(80);
            return { status: "idle" };
          },
        };
      },
      timelineFor: (id) => {
        if (id === "unexpected-digest") return [{ item: { type: "assistant_message", text: "MERGED: 6 done" }, turnEnd: true }];
        if (id === "w-1") return [{ item: { type: "assistant_message", text: `FAIL 1/0/0 deadbeef\n${"detail ".repeat(60)}` }, turnEnd: true }];
        if (refs.includes(id)) return [{ item: { type: "assistant_message", text: `PASS 0/0/0 12345678\n${"detail ".repeat(60)}` }, turnEnd: true }];
        return [];
      },
    });
    try {
      const { id: watchId } = addWatch(
        { owner: "mod-lead", team: "vibesquad", lane: "model-agnostic-ops", items: refs.map((ref) => ({ kind: "agent", ref })) },
        { home: sb.home, now: clock.t },
      );

      // 1) Long watch ping fires while one-chat lead is mid-turn: queued as raw fallback, attemptedAt stays unset.
      clock.t += 2000;
      await h.watch.tick();
      await wait(100);
      const afterTick1 = listWatches({ all: true }, { home: sb.home }).find((x) => x.id === watchId);
      assert.ok((afterTick1?.pings?.[0]?.text?.length ?? 0) > DIGEST_MERGE_MAX, `expected ping > ${DIGEST_MERGE_MAX} chars`);
      assert.equal(digestSpawns, 0, "one-chat must not spawn a digest worker");
      assert.equal(h.sent.length, 0, "mid-turn lead holds raw fallback in pendingWake");
      assert.ok(!afterTick1?.pings?.[0]?.attemptedAt, "attemptedAt must remain unset while held mid-turn");
      assert.ok(!afterTick1?.digestSpawnedAt, "digestSpawnedAt must remain unset");

      // 2) Lane switches to classic before the next retry tick: retry must keep the raw path and NOT spawn a digest.
      writeTeams("classic");
      clock.t += 15_000;
      await h.watch.tick();
      await wait(100);
      const afterRetry = listWatches({ all: true }, { home: sb.home }).find((x) => x.id === watchId);
      assert.equal(digestSpawns, 0, "retry after switching to classic must not spawn a digest for a raw-queued ping");
      assert.equal(h.sent.length, 0, "lead is still mid-turn");
      assert.ok(!afterRetry?.pings?.[0]?.attemptedAt, "attemptedAt must still remain unset until send");
      assert.ok(!afterRetry?.digestSpawnedAt, "digestSpawnedAt must remain unset");

      // 3) Lead finishes turn: receives exactly 1 wake (the truncated raw fallback), never 2.
      lead.status = "idle";
      await h.emit("agent.turn_ended", { agent: lead, turnId: "t-1", outcome: { kind: "completed" } });
      await wait(160);
      assert.equal(digestSpawns, 0, "no digest worker should ever have been spawned");
      assert.equal(h.sent.length, 1, `expected exactly 1 wake (raw), got ${h.sent.length}: ${JSON.stringify(h.sent)}`);
      assert.equal(h.sent[0].to, "mod-lead");
      assert.match(h.sent[0].text, /^Verdicts \(read in code/);
      assert.match(h.sent[0].text, /- agent w-1: FAIL 1\/0\/0 deadbeef/);
      assert.match(h.sent[0].text, /\(\+\d+ chars, see vs log\)/);
      assert.doesNotMatch(h.sent[0].text, /MERGED:/);
      const done = listWatches({ all: true }, { home: sb.home }).find((x) => x.id === watchId);
      assert.ok(done?.pings?.[0]?.attemptedAt, "attemptedAt must be persisted after send");
      assert.ok(done?.pings?.[0]?.deliveredAt, "deliveredAt must be persisted after send");

      // 4) Subsequent retry tick does nothing.
      clock.t += 60_000;
      await h.watch.tick();
      await wait(100);
      assert.equal(h.sent.length, 1);
      assert.equal(digestSpawns, 0);
    } finally {
      h.stop();
    }
  }),
);

test("idea-3047 M1: retry awaiting an earlier watch while markDelivered runs on the raw wake never spawns Flash", async () => {
  const sb = sandbox();
  try {
    const clock = { t: T0 };
    const { id: watchAId } = addWatch(
      { owner: "mod-lead", team: "vibesquad", lane: "model-agnostic-ops", items: [{ kind: "agent", ref: "a-1" }] },
      { home: sb.home, now: clock.t },
    );
    const { id: watchBId } = addWatch(
      { owner: "mod-lead", team: "vibesquad", lane: "model-agnostic-ops", items: [{ kind: "agent", ref: "b-1" }] },
      { home: sb.home, now: clock.t },
    );
    // Seed both watches with pending pings: watchA is earlier in cache.sets, watchB is a >1500 char ping.
    const file = watchesPath({ home: sb.home });
    const doc = JSON.parse(readFileSync(file, "utf8"));
    const setA = doc.sets.find((s) => s.id === watchAId);
    const setB = doc.sets.find((s) => s.id === watchBId);
    setA.pings = [{ key: "done", at: iso(clock.t), text: `Watch ${watchAId} complete: a-1 done` }];
    setB.pings = [{ key: "done", at: iso(clock.t), text: `Watch ${watchBId} complete:\n${"long-detail ".repeat(200)}` }];
    writeFileSync(file, JSON.stringify(doc, null, 2), "utf8");
    const watchBKey = `${watchBId}#done`;

    let digestPaused = true;
    let tickNum = 0;
    let rawDelivered = false;
    let flashSpawnsAfterDelivery = 0;
    let totalFlashSpawns = 0;
    let watchBDeliveries = 0;

    const engine = createWatchEngine({
      home: sb.home,
      tmpdir: sb.tmp,
      now: () => clock.t,
      retryMs: 1000,
      asleep: (_team, _lane, role) => (role === "digest" ? digestPaused : false),
      spawnDigest: async () => {
        totalFlashSpawns++;
        if (rawDelivered) flashSpawnsAfterDelivery++;
        return true;
      },
      deliver: async (d) => {
        if (d.setId === watchBId) {
          watchBDeliveries++;
          return; // Tick 1: queued mid-turn, not yet attempted/delivered.
        }
        if (d.setId === watchAId && tickNum === 2) {
          // While tick 2's offerPending awaits watchA, watchB's raw wake finishes sending and runs markAttempted + markDelivered.
          await engine.markAttempted([watchBKey], "mod-lead");
          rawDelivered = true;
          await engine.markDelivered([watchBKey], "mod-lead");
        }
      },
    });
    engine.start();

    // Tick 1 (one-chat: digest paused): watchB commits to raw fallback without markAttempted.
    tickNum = 1;
    await engine.tick();
    assert.equal(watchBDeliveries, 1, "tick 1 should offer watchB via raw fallback");
    assert.equal(totalFlashSpawns, 0, "tick 1 must not spawn Flash while digest is paused");

    // Switch back to classic (digest unpaused), advance past retryMs, and run tick 2.
    digestPaused = false;
    clock.t += 2000;
    tickNum = 2;
    await engine.tick();

    assert.equal(rawDelivered, true, "watchB raw wake should have completed during tick 2");
    assert.equal(flashSpawnsAfterDelivery, 0, "retry must never spawn Flash after raw wake delivered");
    assert.equal(totalFlashSpawns, 0, "no Flash spawn should occur at all");
    assert.equal(watchBDeliveries, 1, "watchB must not be re-delivered after markDelivered");
  } finally {
    sb.cleanup();
  }
});

test("idea-3047 M2a: lane hold applied during ping 1 prevents ping 2 (>1500 char Overlord escalation) from falling back", async () => {
  const sb = sandbox();
  try {
    const clock = { t: T0 };
    const { id: watchId } = addWatch(
      { owner: "mod-lead", team: "vibesquad", lane: "model-agnostic-ops", items: [{ kind: "agent", ref: "w-1" }] },
      { home: sb.home, now: clock.t },
    );
    const file = watchesPath({ home: sb.home });
    const doc = JSON.parse(readFileSync(file, "utf8"));
    const set = doc.sets.find((s) => s.id === watchId);
    set.pings = [
      { key: "p1", at: iso(clock.t), text: `Watch ${watchId} ping 1` },
      { key: "p2-overlord", at: iso(clock.t + 100), target: "overlord", text: `Watch ${watchId} escalation:\n${"long-detail ".repeat(200)}` },
    ];
    writeFileSync(file, JSON.stringify(doc, null, 2), "utf8");

    let laneHeld = false;
    const offered = [];
    let digestSpawns = 0;

    const engine = createWatchEngine({
      home: sb.home,
      tmpdir: sb.tmp,
      now: () => clock.t,
      retryMs: 1000,
      // When the source lane is held, both asleep(team, lane) AND asleep(team, lane, "digest") return true.
      asleep: (team, lane) => team === "vibesquad" && lane === "model-agnostic-ops" && laneHeld,
      spawnDigest: async () => {
        digestSpawns++;
        return true;
      },
      deliver: async (d) => {
        offered.push(d);
        await engine.markAttempted([d.key], d.owner);
        if (d.pingKey === "p1") {
          // Source lane is put on hold while ping 1 is being delivered.
          laneHeld = true;
        }
      },
    });
    engine.start();

    await engine.tick();
    assert.deepEqual(offered.map((d) => d.pingKey), ["p1"], "ping 2 must not be offered once source lane is held during ping 1");
    assert.equal(digestSpawns, 0, "no Flash digest should spawn for held source lane");
    const mid = listWatches({ all: true }, { home: sb.home }).find((x) => x.id === watchId);
    assert.ok(!mid?.pings?.find((p) => p.key === "p2-overlord")?.attemptedAt, "held ping 2 must remain unattempted");

    // Release the hold -> next tick offers ping 2 (and since it wasn't offered while held, no retryMs wait is needed).
    laneHeld = false;
    await engine.tick();
    assert.equal(digestSpawns, 1, "unheld source lane resumes normal delivery for ping 2");
  } finally {
    sb.cleanup();
  }
});

test(
  "idea-3047 M2b: flushWake drops queued Overlord watch ping when source lane is put on hold while Overlord lane stays awake",
  withPluginEnv(async (sb) => {
    const teamsFile = join(sb.home, "teams.json");
    writeFileSync(
      teamsFile,
      JSON.stringify({
        teams: [
          {
            id: "vibesquad",
            name: "VibeSquad",
            lanes: [
              { id: "vibesquad", name: "Hub", paths: ["VibeSquad"] },
              { id: "model-agnostic-ops", name: "Mod", controller: "one-chat", paths: ["VibeSquad"] },
            ],
            paths: ["VibeSquad"],
          },
        ],
      }),
      "utf8",
    );

    let sourceLaneHeld = false;
    const clock = { t: Date.now() };
    const overlord = { ...mk("hub-lead", "lead", "vibesquad"), status: "running" };
    const modLead = { ...mk("mod-lead", "lead", "model-agnostic-ops"), status: "running" };
    const agents = new Map([["hub-lead", overlord], ["mod-lead", modLead]]);
    const h = await pluginHarness(sb, agents, {
      watchSets: { now: () => clock.t },
      deps: {
        teamAsleep: (team, lane, role) => {
          if (team === "vibesquad" && lane === "model-agnostic-ops") {
            if (sourceLaneHeld) return true;
            return role === "lead" || role === "digest" || role === "kick";
          }
          return false; // Overlord's lane (vibesquad) stays awake.
        },
      },
    });
    try {
      const { id: watchId } = addWatch(
        { owner: "mod-lead", team: "vibesquad", lane: "model-agnostic-ops", items: [{ kind: "agent", ref: "w-1" }] },
        { home: sb.home, now: clock.t },
      );
      const file = watchesPath({ home: sb.home });
      const doc = JSON.parse(readFileSync(file, "utf8"));
      const set = doc.sets.find((s) => s.id === watchId);
      set.pings = [{ key: "esc-overlord", at: iso(clock.t), target: "overlord", text: `Watch ${watchId} escalated to Overlord` }];
      writeFileSync(file, JSON.stringify(doc, null, 2), "utf8");

      // 1) Source lane is awake: Overlord escalation queues in pendingWake for mid-turn hub-lead.
      await h.watch.tick();
      await wait(100);
      assert.equal(h.sent.length, 0, "mid-turn Overlord holds queued ping");

      // 2) Source lane is put on hold while Overlord stays awake; Overlord finishes turn -> flushWake must drop the held ping unattempted.
      sourceLaneHeld = true;
      overlord.status = "idle";
      await h.emit("agent.turn_ended", { agent: overlord, turnId: "t-ov-1", outcome: { kind: "completed" } });
      await wait(120);
      assert.equal(h.sent.length, 0, "awake Overlord must not receive watch ping from a held source lane");
      const heldSet = listWatches({ all: true }, { home: sb.home }).find((x) => x.id === watchId);
      assert.ok(!heldSet?.pings?.[0]?.attemptedAt, "dropped Overlord ping must stay unattempted");

      // 3) Release source lane hold -> next watch.tick() re-offers and delivers to Overlord once.
      sourceLaneHeld = false;
      clock.t += 5000;
      await h.watch.tick();
      await wait(120);
      assert.equal(h.sent.length, 1, "unheld source lane should deliver escalated ping to Overlord");
      assert.equal(h.sent[0].to, "hub-lead");
      assert.match(h.sent[0].text, new RegExp(`Watch ${watchId} escalated to Overlord`));
    } finally {
      h.stop();
    }
  }),
);

test(
  "idea-3047 L1: watchDelivered stays bounded and evicts oldest entries FIFO",
  withPluginEnv(async (sb) => {
    const clock = { t: Date.now() };
    const lead = { ...mk("lead-1", "lead", "bug-chaser"), status: "idle" };
    const agents = new Map([["lead-1", lead]]);
    const h = await pluginHarness(sb, agents, {
      watchSets: { now: () => clock.t },
      deps: { watchDeliveredMax: 3, leadWakeCooldownMs: 0 },
    });
    try {
      const watchIds = [];
      for (let i = 1; i <= 5; i++) {
        const ref = `w-${i}`;
        agents.set(ref, { ...mk(ref, "worker", "bug-chaser"), status: "closed", archivedAt: new Date(clock.t + 1000).toISOString() });
        const { id } = addWatch(
          { owner: "lead-1", team: "vibesquad", lane: "bug-chaser", items: [{ kind: "agent", ref }] },
          { home: sb.home, now: clock.t },
        );
        watchIds.push(id);
        clock.t += 2000;
        await h.watch.tick();
        await wait(60);
      }
      assert.equal(h.sent.length, 5, "all 5 watches should deliver");
      const delivered = h.stop.watchDelivered;
      assert.equal(delivered.size, 3, "watchDelivered must not exceed watchDeliveredMax");
      const keys = [...delivered];
      assert.ok(!keys.some((k) => k.startsWith(`${watchIds[0]}#`)), "oldest entry (1) must be evicted");
      assert.ok(!keys.some((k) => k.startsWith(`${watchIds[1]}#`)), "second oldest entry (2) must be evicted");
      assert.ok(keys.some((k) => k.startsWith(`${watchIds[2]}#`)), "entry 3 must remain");
      assert.ok(keys.some((k) => k.startsWith(`${watchIds[3]}#`)), "entry 4 must remain");
      assert.ok(keys.some((k) => k.startsWith(`${watchIds[4]}#`)), "entry 5 must remain");
    } finally {
      h.stop();
    }
  }),
);

test("idea-3380: a Review whose turn ended cancelled with no report stalls as ended-early (with the cause), not NO VERDICT; a new turn clears it", async () => {
  const sb = sandbox();
  try {
    addWatch({ owner: "lead-1", stallMin: 15, items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: T0 });
    let text = "";
    const { engine, delivered, clock } = engineFor(sb, { lastMessage: async () => text });
    engine.onRunnerEvent(agentEv("w-1", "running", { labels: { role: "worker", profile: "Review" } }));
    engine.onRunnerEvent({ kind: "turn_started", agentId: "w-1" });
    engine.onRunnerEvent(agentEv("w-1", "idle", { labels: { role: "worker", profile: "Review" } }));
    engine.onRunnerEvent({ kind: "turn_ended", agentId: "w-1", outcome: { kind: "cancelled", reason: "cancelled by refused command: git show a | sed -n 1p" } });
    clock.t = T0 + MIN;
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /STALLED \(ended-early \(cancelled: cancelled by refused command: git show a \| sed -n 1p\)\)/);
    assert.doesNotMatch(delivered[0].text, /NO VERDICT/);
    // A completed follow-up turn with a typed verdict clears the early-exit mark.
    addWatch({ owner: "lead-1", stallMin: 15, items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: clock.t });
    clock.t += MIN;
    engine.onRunnerEvent({ kind: "turn_started", agentId: "w-1" });
    engine.onRunnerEvent(agentEv("w-1", "running", { labels: { role: "worker", profile: "Review" } }));
    text = "FAIL 1/0/0 ea0c2bc";
    engine.onRunnerEvent(agentEv("w-1", "idle", { labels: { role: "worker", profile: "Review" } }));
    engine.onRunnerEvent({ kind: "turn_ended", agentId: "w-1", outcome: { kind: "completed" } });
    clock.t += MIN;
    await engine.tick();
    // A stall ping leaves its set armed, so both sets now complete on the new turn's verdict.
    assert.deepEqual(delivered.map((d) => d.pingKey), ["stall-1", "done", "done"]);
    for (const d of delivered.slice(1)) {
      assert.match(d.text, /agent w-1: done — FAIL 1\/0\/0 ea0c2bc/);
      assert.doesNotMatch(d.text, /ended-early/);
    }
  } finally {
    sb.cleanup();
  }
});

// ---- idea-3453: a follow-up to an idle / auto-archived worker, then `vs watch add`: the previous final must not complete it ----

test("idea-3453: idle auto-archived worker -> follow-up prompt -> watch add: no completion until the new turn ends", async () => {
  const sb = sandbox();
  try {
    const clock = { t: T0 };
    let text = "round 1 report";
    const { engine, delivered } = engineFor(sb, { clock, lastMessage: async () => text });
    // Round 1 runs and ends; the done-report path auto-archives the worker.
    engine.onRunnerEvent({ kind: "turn_started", agentId: "w-1" });
    engine.onRunnerEvent(agentEv("w-1", "running"));
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    engine.onRunnerEvent({ kind: "turn_ended", agentId: "w-1" });
    engine.onRunnerEvent({ kind: "remove", agentId: "w-1" });
    // The lead's follow-up lands (unarchive + input) and only THEN does the lead run `vs watch add`. The watcher's cached status
    // is still the archived idle one (a backend that swallowed the revived worker's roster events, rn-c3b50fd333a7 12-22).
    clock.t = T0 + 10 * MIN;
    engine.onRunnerEvent({ kind: "timeline", agentId: "w-1", type: "input", ts: clock.t });
    clock.t += 100;
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: clock.t });
    clock.t += 1000;
    await engine.tick();
    assert.equal(delivered.length, 0, JSON.stringify(delivered));
    assert.equal(engine.get(id).items[0].state, "waiting", JSON.stringify(engine.get(id).items[0]));
    assert.equal(engine.get(id).items[0].phase, "prompted");
    clock.t += 10_000;
    await engine.tick(); // a second set / tick 10 s later still waits (w-3e54f900)
    assert.equal(delivered.length, 0);
    // The follow-up's turn runs and ends: its reply completes the item.
    clock.t += 5 * MIN;
    engine.onRunnerEvent({ kind: "turn_started", agentId: "w-1" });
    engine.onRunnerEvent(agentEv("w-1", "running"));
    await engine.tick();
    assert.equal(delivered.length, 0);
    text = "round 2 report";
    clock.t += MIN;
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    engine.onRunnerEvent({ kind: "turn_ended", agentId: "w-1" });
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /round 2 report/);
    assert.doesNotMatch(delivered[0].text, /round 1 report/);
  } finally {
    sb.cleanup();
  }
});

test("idea-3453: snapshot only (no events): lastPromptAt newer than lastProgressAt keeps an idle worker's old final from completing", async () => {
  const sb = sandbox();
  try {
    const clock = { t: T0 + 10 * MIN };
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }, { kind: "agent", ref: "w-2" }] }, { home: sb.home, now: clock.t });
    const iso_ = (ms) => new Date(ms).toISOString();
    // w-1: archived, previous turn ended at T0, follow-up prompt just before the watch. w-2: idle (not archived), same shape.
    const snaps = {
      "w-1": { id: "w-1", status: "idle", archivedAt: iso_(T0), lastProgressAt: iso_(T0), lastPromptAt: iso_(clock.t - 200), labels: { role: "worker" } },
      "w-2": { id: "w-2", status: "idle", lastProgressAt: iso_(T0), lastPromptAt: iso_(clock.t - 200), labels: { role: "worker" } },
    };
    const { engine, delivered } = engineFor(sb, { clock, getAgent: async (ref) => snaps[ref], lastMessage: async () => "round 1 report" });
    clock.t += 1000;
    await engine.tick();
    assert.equal(delivered.length, 0, JSON.stringify(delivered));
    const items = engine.get(id).items;
    assert.deepEqual(items.map((i) => i.state), ["waiting", "waiting"], JSON.stringify(items));
  } finally {
    sb.cleanup();
  }
});

test("idea-3453: an already-idle archived worker with no newer input still completes at once with its final message", async () => {
  const sb = sandbox();
  try {
    const clock = { t: T0 + 10 * MIN };
    const iso_ = (ms) => new Date(ms).toISOString();
    const snap = { id: "w-1", status: "idle", archivedAt: iso_(T0 + 1000), lastPromptAt: iso_(T0), lastProgressAt: iso_(T0 + 500), labels: { role: "worker" } };
    const { engine, delivered } = engineFor(sb, { clock, getAgent: async () => snap, lastMessage: async (_r, o) => (o?.completedOnly ? "PASS 0/0/0 abc1234 old report" : "") });
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: clock.t });
    clock.t += 1000;
    await engine.tick();
    assert.equal(engine.get(id).items[0].state, "done", JSON.stringify(engine.get(id).items[0]));
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /old report/);
  } finally {
    sb.cleanup();
  }
});

test("idea-3453: a revived worker whose follow-up never runs stalls prompt-unanswered after stallMin, not done", async () => {
  const sb = sandbox();
  try {
    const clock = { t: T0 };
    const { engine, delivered } = engineFor(sb, { clock, lastMessage: async () => "round 1 report" });
    engine.onRunnerEvent(agentEv("w-1", "idle"));
    engine.onRunnerEvent({ kind: "turn_ended", agentId: "w-1" });
    engine.onRunnerEvent({ kind: "remove", agentId: "w-1" });
    clock.t += MIN;
    engine.onRunnerEvent({ kind: "timeline", agentId: "w-1", type: "input", ts: clock.t });
    const { id } = addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }], stallMin: 15 }, { home: sb.home, now: clock.t + 50 });
    await engine.tick();
    clock.t += 16 * MIN;
    await engine.tick();
    const item = engine.get(id).items[0];
    assert.equal(item.state, "stalled", JSON.stringify(item));
    assert.equal(item.reason, "prompt-unanswered");
    assert.ok(!delivered.some((d) => /round 1 report/.test(d.text)), JSON.stringify(delivered));
  } finally {
    sb.cleanup();
  }
});

test("idea-3585: watch completion line skips mid-turn narration before the verdict line", async () => {
  const sb = sandbox();
  try {
    const clock = { t: T0 };
    const pass = "PASS 0/0/4 823839cd8..cef871aa2";
    const fullTurn = `Release files are display-only. Now check the tests.\n${pass}\nAll findings resolved.`;
    const { engine, delivered } = engineFor(sb, { clock, getAgent: cleanSnapshot, lastMessage: async () => fullTurn });
    const okProv = { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false };
    engine.onRunnerEvent(agentEv("rn-252", "running", { labels: { role: "worker", profile: "Review" }, chainProvenance: okProv }));
    addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "rn-252" }] }, { home: sb.home, now: clock.t });
    clock.t += 1000;
    engine.onRunnerEvent(agentEv("rn-252", "idle", { labels: { role: "worker", profile: "Review" }, chainProvenance: okProv }));
    engine.onRunnerEvent({ kind: "turn_ended", agentId: "rn-252" });
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /PASS 0\/0\/4 823839cd8\.\.cef871aa2 All findings resolved\./);
    assert.doesNotMatch(delivered[0].text, /Release files are display-only/);
  } finally {
    sb.cleanup();
  }
});

test("H1: watchedRefs and watchedScope return null on corrupt watches.json (even after a valid cache) and recover once repaired", async () => {
  const sb = sandbox();
  try {
    const file = join(sb.home, "watches.json");
    const { engine } = engineFor(sb);
    // Initially corrupt -> null.
    writeFileSync(file, "{broken");
    assert.equal(engine.watchedRefs(), null);
    assert.equal(engine.watchedScope(), null);
    // Repaired -> valid set + scope.
    writeFileSync(file, JSON.stringify({
      version: 1,
      sets: [{ id: "ws-1", owner: "lead-a", team: "vibesquad", lane: "feat", createdAt: new Date(T0).toISOString(), stallMin: 15, items: [{ kind: "agent", ref: "w-1", state: "waiting", since: new Date(T0).toISOString() }], pings: [] }],
    }));
    assert.deepEqual([...engine.watchedRefs()], ["w-1"]);
    const scope = engine.watchedScope();
    assert.deepEqual([...scope.refs], ["w-1"]);
    assert.deepEqual([...scope.owners], ["lead-a"]);
    assert.deepEqual([...scope.lanes], ["vibesquad\0feat"]);
    // Corrupted AFTER a valid cache -> MUST return null, never the stale cache.
    writeFileSync(file, "{corrupt-again");
    assert.equal(engine.watchedRefs(), null);
    assert.equal(engine.watchedScope(), null);
    // Deleted -> empty set/scope again (ENOENT is valid empty registry).
    rmSync(file);
    assert.deepEqual([...engine.watchedRefs()], []);
    assert.deepEqual([...engine.watchedScope().lanes], []);
  } finally {
    sb.cleanup();
  }
});

test("idea-3467: a snapshot discarded when an event arrives mid-read is retried soon (not 60s), without a tight loop", async () => {
  const sb = sandbox();
  try {
    const clock = { t: T0 };
    let reads = 0;
    let engine;
    const getAgent = async (ref) => {
      reads++;
      if (reads === 1) {
        // Simulate a runner event arriving mid-read so the first snapshot is discarded.
        clock.t += 100;
        engine.onRunnerEvent(agentEv(ref, "running"));
        return { id: ref, status: "running", labels: { role: "worker" } };
      }
      return { id: ref, status: "idle", labels: { role: "worker" } };
    };
    engine = createWatchEngine({
      home: sb.home,
      tmpdir: sb.tmp,
      now: () => clock.t,
      getAgent,
      alive: () => false,
      deliver: () => true,
      retryMs: 0,
    });
    engine.start();
    addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "rn-mid" }] }, { home: sb.home, now: clock.t });
    await engine.tick();
    assert.equal(reads, 1, "first read ran and was discarded due to mid-read event");

    // Immediate next tick (1s later) must NOT tight-loop.
    clock.t += 1_000;
    await engine.tick();
    assert.equal(reads, 1, "must not tight-loop immediately after mid-read discard");

    // Soon after (well under SNAP_REFRESH_MS = 60s), it retries.
    clock.t += 5_000;
    await engine.tick();
    assert.equal(reads, 2, "discarded snapshot must be retried well before 60s");
  } finally {
    sb.cleanup();
  }
});

test("idea-3467: a mid-read input event that cleared lastSnap is not re-throttled on discard", async () => {
  const sb = sandbox();
  try {
    const clock = { t: T0 };
    let reads = 0;
    let engine;
    const getAgent = async (ref) => {
      reads++;
      if (reads === 1) {
        clock.t += 100;
        engine.onRunnerEvent({ kind: "timeline", type: "input", agentId: ref, ts: clock.t });
        return { id: ref, status: "running", labels: { role: "worker" } };
      }
      return { id: ref, status: "idle", labels: { role: "worker" } };
    };
    engine = createWatchEngine({
      home: sb.home,
      tmpdir: sb.tmp,
      now: () => clock.t,
      getAgent,
      alive: () => false,
      deliver: () => true,
      retryMs: 0,
    });
    engine.start();
    addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "rn-mid-in" }] }, { home: sb.home, now: clock.t });
    await engine.tick();
    assert.equal(reads, 1);

    clock.t += 100;
    await engine.tick();
    assert.equal(reads, 2, "input-cleared lastSnap must stay deleted for immediate reread");
  } finally {
    sb.cleanup();
  }
});

test("solid794 H1: a saved FAIL is not replaced by an older run's PASS; a later run's result does replace it", () => {
  const created = NOW - 10 * MIN;
  const item = { kind: "suite", ref: "rn-a", phase: "finished", state: "fail", report: "FAIL 2/3 pass, 1 fail", run: { agentId: "rn-a", pid: 22, startedAt: new Date(NOW - 4 * MIN).toISOString() } };
  const set = { id: "w", createdAt: created, items: [item] };
  const ctx = (result) => ({ now: NOW, startedAt: created, agents: new Map(), reports: new Map(), suite: { result, lock: null }, restarts: [], alive: () => false });
  const older = FULL(11, { startedAt: NOW - 8 * MIN, finishedAt: NOW - 7 * MIN, tests: 5, pass: 5, fail: 0, failingFiles: [] });
  const r = classifyItem(item, set, ctx({ ...PART(33), lastFull: older }));
  assert.equal(r.state, "fail");
  assert.equal(r.report, item.report);
  const later = FULL(44, { startedAt: NOW - 2 * MIN, finishedAt: NOW - MIN, tests: 5, pass: 5, fail: 0, failingFiles: [] });
  assert.equal(classifyItem(item, set, ctx(later)).state, "done");
  const same = FULL(22, { startedAt: new Date(NOW - 4 * MIN).toISOString(), finishedAt: NOW - MIN, tests: 3, pass: 2, fail: 1, failingFiles: [] });
  assert.equal(classifyItem(item, set, ctx(same)).state, "fail");
});

test("solid794 M1: the lock is read before the record, so a death published during the snapshot is not lost", async () => {
  const sb = sandbox();
  const orig = fsDefault.readFileSync;
  try {
    const paths = suitePaths(sb.tmp);
    const run = FULL(111);
    writeFileSync(paths.lock, JSON.stringify(run));
    const w = await suiteWatch(sb, NOW);
    assert.equal(w.item().phase, "running");
    // The next snapshot: right after the lock is read, the stealer writes the died record and removes the lock.
    fsDefault.readFileSync = function (f, ...rest) {
      const out = orig.call(this, f, ...rest);
      if (String(f) === paths.lock) {
        fsDefault.readFileSync = orig;
        recordDied(paths, run);
        rmSync(paths.lock, { force: true });
      }
      return out;
    };
    w.clock.t += MIN;
    await w.engine.tick();
    assert.notEqual(w.item().phase, "queued", "a lock seen gone must come with its record");
    assert.equal(w.item().phase, "died");
  } finally {
    fsDefault.readFileSync = orig;
    sb.cleanup();
  }
});

test("solid810 H1: the tracked run survives a queued phase; its later death is still reported", async () => {
  const sb = sandbox();
  try {
    const paths = suitePaths(sb.tmp);
    const run = FULL(111);
    writeFileSync(paths.lock, JSON.stringify(run));
    const w = await suiteWatch(sb, NOW);
    assert.equal(w.item().phase, "running");
    assert.ok(w.item().tracked, "the live full lock of ours is stored on the item");
    rmSync(paths.lock, { force: true }); // a temporary claim hides the lock: the item reads queued, overwriting phaseSince
    w.clock.t += MIN;
    await w.engine.tick();
    assert.equal(w.item().phase, "queued");
    recordDied(paths, run);
    w.clock.t += MIN;
    await w.engine.tick();
    assert.equal(w.item().phase, "died");
  } finally {
    sb.cleanup();
  }
});

test("solid810 H2: a saved died verdict is not replaced by a record of the same run", () => {
  const created = NOW - 10 * MIN;
  const startedAt = new Date(NOW - 4 * MIN).toISOString();
  const item = { kind: "suite", ref: "rn-a", phase: "died", state: "stalled", reason: "died", report: "suite holder pid 22 died with no result", run: { agentId: "rn-a", pid: 22, startedAt } };
  const set = { id: "w", createdAt: created, items: [item] };
  const ctx = { now: NOW, startedAt: created, agents: new Map(), reports: new Map(), restarts: [], alive: () => false,
    suite: { result: FULL(22, { startedAt, finishedAt: NOW - MIN, tests: 5, pass: 5, fail: 0, failingFiles: [] }), lock: null } };
  const r = classifyItem(item, set, ctx);
  assert.equal(r.state, "stalled");
  assert.equal(r.reason, "died");
});

test("solid810 L1: an agent-scoped watch does not read the nested lastFull of a full record of another agent", () => {
  const created = NOW - 10 * MIN;
  const item = { kind: "suite", ref: "rn-a", phase: "queued", state: "waiting" };
  const set = { id: "w", createdAt: created, items: [item] };
  const nested = FULL(11, { agentId: "rn-a", startedAt: NOW - 3 * MIN, finishedAt: NOW - 2 * MIN, tests: 5, pass: 5, fail: 0, failingFiles: [] });
  const outer = FULL(12, { agentId: "rn-other", startedAt: NOW - MIN, finishedAt: NOW - 30000, tests: 5, pass: 5, fail: 0, failingFiles: [], lastFull: nested });
  const r = classifyItem(item, set, { now: NOW, startedAt: created, agents: new Map(), reports: new Map(), restarts: [], alive: () => false, suite: { result: outer, lock: null } });
  assert.notEqual(r.state, "done");
});

test("watch delivery checks the original registration, archive, cancel and report across ticks", async () => {
  const { agentWakeFields, withWakeOrigins } = await import("../server/wake-origin.mjs");
  const { reduceTurn } = await import("../server/backend/runner-backend.mjs");
  const origin = agentWakeFields({ id: "restricted", role: "lead", modeId: "plan" });
  for (const source of ["registration", "archive", "cancel", "report", "input", "internal"]) {
    const sb = sandbox();
    try {
      withWakeOrigins(source === "registration" ? origin : {}, () =>
        addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: T0 }));
      const { engine, delivered } = engineFor(sb);
      engine.onRunnerEvent(agentEv("w-1", "idle"));
      if (source === "cancel") {
        const turn = { status: "running" };
        reduceTurn(turn, { type: "cancel", ...origin });
        reduceTurn(turn, { type: "cancel" });
        engine.onRunnerEvent({ agentId: "w-1", ...reduceTurn(turn, { type: "status", status: "idle", seq: 3 }) });
      } else if (source === "input") {
        const turn = { status: "idle" };
        reduceTurn(turn, { type: "input", ...origin });
        engine.onRunnerEvent({ agentId: "w-1", ...reduceTurn(turn, { type: "status", status: "running" }) });
        engine.onRunnerEvent({ agentId: "w-1", ...reduceTurn(turn, { type: "exit", code: 1, seq: 4 }) });
      } else if (source === "report") {
        engine.onLogEntry("vs", { ...doneEntry("w-1", T0 + 1), ...origin });
      } else engine.onRunnerEvent({ kind: "remove", agentId: "w-1", ...(source === "archive" ? origin : {}) });
      await engine.tick();
      assert.equal(delivered.length, source === "internal" ? 1 : 0, source);
    } finally { sb.cleanup(); }
  }
});

test("r10 A1 read-only Review steering a running Lead still flushes an authorized pending watch", withPluginEnv(async sb => {
  const { withExactWakeOrigins, agentWakeFields, mayWake } = await import("../server/wake-origin.mjs");
  const { agentMay } = await import("../runner/runner.mjs");
  const { reduceTurn } = await import("../server/backend/runner-backend.mjs");
  const now = Date.now();
  const lead = { wakeVersion: 1, wakeOrigins: [], ...mk("rn-lead00000001", "lead", "vibesquad"), status: "running" };
  const worker = { wakeVersion: 1, wakeOrigins: [], ...mk("rn-work00000001", "worker", "vibesquad"), status: "closed", archivedAt: iso(now + 1000) };
  const h = await pluginHarness(sb, new Map([[lead.id, lead], [worker.id, worker]]), {
    watchSets: { now: () => now + 2000 },
    timelineFor: () => [{ item: { type: "assistant_message", text: "PASS 0/0/0 deadbeef" }, turnEnd: true }],
  });
  try {
    const { id: watchId } = addWatch({ owner: lead.id, team: "vibesquad", lane: "vibesquad", items: [{ kind: "agent", ref: worker.id }] }, { home: sb.home, now });
    await h.watch.tick();
    await wait(100);
    assert.equal(h.sent.length, 0);
    const reviewer = { id: "review-1", team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Review" };
    const target = { id: lead.id, status: lead.status, meta: lead.labels };
    assert.equal(agentMay(reviewer, "input", target), true);
    assert.equal(agentMay(reviewer, "input", { ...target, status: "parked" }), false);
    const turn = { status: lead.status };
    reduceTurn(turn, { type: "input", steerOnly: true, text: "review note", ...agentWakeFields(reviewer) });
    lead.status = "idle";
    Object.assign(lead, agentWakeFields(reviewer));
    const ended = reduceTurn(turn, { type: "status", status: lead.status, seq: 3 });
    assert.equal(ended.kind, "turn_ended");
    assert.equal(mayWake(ended), false);
    await withExactWakeOrigins(ended, () => h.emit("agent.turn_ended", { agent: lead, turnId: ended.turnId, outcome: ended.outcome }));
    await wait(250);
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].to, lead.id);
    assert.equal(h.sent[0].serverPing, true);
    assert.ok(h.sent[0].text.includes(watchId));
  } finally { h.stop(); }
}));

test("watch polls merge persisted origins and ignore the tick caller", async () => {
  const { agentWakeFields, withWakeOrigins } = await import("../server/wake-origin.mjs");
  const restricted = agentWakeFields(null);
  const allowed = agentWakeFields({ id: "lead", role: "lead" });
  for (const denied of [false, true]) {
    const sb = sandbox();
    try {
      addWatch({ owner: "lead-1", items: [{ kind: "agent", ref: "w-1" }] }, { home: sb.home, now: T0 });
      const { engine, delivered } = engineFor(sb);
      engine.onRunnerEvent(agentEv("w-1", "idle", denied ? restricted : allowed));
      engine.onRunnerEvent({ kind: "remove", agentId: "w-1", ...allowed });
      await withWakeOrigins(denied ? {} : restricted, () => engine.tick());
      assert.equal(delivered.length, denied ? 0 : 1);
    } finally { sb.cleanup(); }
  }
});

import { resolveWakeSources, formatWakeOrigin } from "../server/wake-origin.mjs";

test("idea-4649: resolveWakeSources reports concise refusal details without leaking tokens or labels", async () => {
  const refusals = [];
  const onRefuse = (info) => refusals.push(info);
  const deniedEntry = { agent: "rn-w", wakeOrigins: [{ id: "rn-rev", role: "worker", readOnlySpawn: true, token: "SECRET", labels: { bad: "x" } }] };
  assert.equal(await resolveWakeSources(deniedEntry, () => null, onRefuse), null);
  assert.equal(await resolveWakeSources({ agent: "rn-w", refs: "not-an-array" }, () => null, onRefuse), null);
  assert.equal(await resolveWakeSources({ agent: "plugin", refs: ["rn-miss"] }, () => null, onRefuse), null);
  assert.equal(await resolveWakeSources({ agent: "plugin", refs: ["rn-nov"] }, (id) => ({ id, status: "idle" }), onRefuse), null);
  assert.equal(await resolveWakeSources({ agent: "plugin", refs: ["rn-bad"] }, () => ({ id: "rn-other", wakeVersion: 1, wakeOrigins: [] }), onRefuse), null);
  assert.equal(await resolveWakeSources({ agent: "plugin", refs: ["rn-err"] }, () => { throw new Error("boom"); }, onRefuse), null);
  assert.deepEqual(refusals, [
    { agentId: "rn-w", reason: "origin-denied", origin: "rn-rev(readOnly)" },
    { agentId: "rn-w", reason: "invalid-refs", origin: "none" },
    { agentId: "rn-miss", reason: "missing-snapshot", origin: "none" },
    { agentId: "rn-nov", reason: "missing-wake-version", origin: "none" },
    { agentId: "rn-bad", reason: "id-mismatch", origin: "none" },
    { agentId: "rn-err", reason: "lookup-error", origin: "none" },
  ]);
  const formatted = formatWakeOrigin(deniedEntry);
  assert.doesNotMatch(formatted, /SECRET|labels|bad/);
});

for (const state of ["missing", "incomplete", "clean", "missing owner", "steered owner", "restricted"]) {
  test(`r10 A3 watch verifies ${state} snapshots before pinging a Lead`, async t => {
    const sb = sandbox();
    t.after(sb.cleanup);
    const owner = "rn-lead", ref = "rn-watched";
    const origin = { id: "rn-writer", profile: "Implement", role: "worker", readOnlySpawn: false };
    addWatch({ owner, items: [{ kind: "agent", ref }], stallMin: 1 }, { home: sb.home, now: T0 });
    const { engine, delivered, clock } = engineFor(sb, {
      getAgent: async id => {
        if (id === owner && state === "missing owner" || id === ref && state === "missing") return null;
        if (id === ref && state === "incomplete") return { id, status: "idle" };
        return { id, status: "idle", wakeVersion: 1, wakeOrigins:
          (id === owner && state === "steered owner") || (id === ref && state === "restricted")
            ? [{ id: "rn-review", readOnlySpawn: true }] : id === ref ? [origin] : [] };
      },
      lastMessage: async () => "finished",
    });
    await engine.tick();
    clock.t += 2 * MIN;
    await engine.tick();
    const allowed = state === "clean" || state.endsWith("owner");
    assert.equal(delivered.length, allowed ? 1 : 0);
    if (allowed) {
      assert.equal(delivered[0].owner, owner);
      assert.deepEqual(delivered[0].wakeOrigins, [origin]);
    }
  });
}

test("r9 nested watch refs cannot be treated as unstamped system work", async () => {
  for (const src of [{ set: { items: [{ ref: "rn-missing" }] } }, { refs: [{ id: "rn-missing" }] }, { refs: [{ "rn-missing": true }] },
    { set: { items: [{ refs: ["rn-missing"] }] } }, { crossLine: { reviewerId: "rn-missing" } }]) {
    assert.equal(await resolveWakeSources({ agent: "watch", ...src }, () => null), null);
  }
});

test("r9 watch backfill checks a report's other sources before using its text", async t => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const ref = "rn-watched";
  addWatch({ owner: "rn-lead", items: [{ kind: "agent", ref }] }, { home: sb.home, now: T0 });
  mkdirSync(join(sb.home, "teams", "vibesquad"), { recursive: true });
  appendFileSync(join(sb.home, "teams", "vibesquad", "log.jsonl"),
    JSON.stringify(doneEntry(ref, T0 + 1000, "PASS: while down", ["rn-missing"])) + "\n");
  const { engine, delivered } = engineFor(sb, {
    getAgent: id => id === "rn-missing" ? null : cleanSnapshot(id),
  });
  await engine.tick();
  assert.equal(delivered.length, 0);
});

test("idea-4055: mixed primary/legacy snapshot during mirror reap does not mask a published PASS with stalled/died", async () => {
  const sb = sandbox();
  const legacy = join(sb.dir, "legacy");
  const orig = fsDefault.readFileSync;
  try {
    mkdirSync(legacy, { mode: 0o700 });
    const mine = suitePaths(sb.tmp);
    const old = suitePaths(legacy);
    const run = FULL(111, { startedAt: NOW - 3 * MIN });
    const next = FULL(222, { startedAt: NOW + 1000 });
    writeFileSync(mine.lock, JSON.stringify(run));
    writeFileSync(old.lock, JSON.stringify({ ...run, mirrorOf: mine.lock }));

    const a = addWatch({ owner: "lead-a", items: [{ kind: "suite" }] }, { home: sb.home, now: NOW - 10 * MIN });
    const ctl = engineFor(sb, { clock: { t: NOW + 2000 }, alive: (pid) => pid === 111 || pid === 222, legacyTmpdir: legacy });
    await ctl.engine.tick();
    assert.equal(ctl.engine.get(a.id).items[0].phase, "running");

    // Simulate the race at mirror reap: while reading legacy, the runner publishes PASS to primary/last and drops
    // primary/lock (exiting before releasing legacy/lock), then the next runner takes primary/lock and reaps the mirror.
    fsDefault.readFileSync = function (f, ...rest) {
      const out = orig.call(this, f, ...rest);
      if (String(f) === old.lock) {
        fsDefault.readFileSync = orig;
        writeFileSync(mine.last, JSON.stringify({ ...run, finishedAt: NOW + 2500, tests: 9, pass: 9, fail: 0, failingFiles: [] }));
        rmSync(mine.lock, { force: true });
        writeFileSync(mine.lock, JSON.stringify(next));
        recordDied(old, run);
        writeFileSync(old.lock, JSON.stringify({ ...next, mirrorOf: mine.lock }));
      }
      return out;
    };
    ctl.clock.t = NOW + 3000;
    await ctl.engine.tick();
    const settled = ctl.engine.get(a.id);
    assert.equal(settled.items[0].state, "done");
    assert.match(settled.items[0].report, /^PASS 9\/9/);
    assert.ok(settled.firedAt, "watch set fires completion ping");
    assert.equal(ctl.delivered.length, 1);
    assert.match(ctl.delivered[0].text, /PASS 9\/9/);
  } finally {
    fsDefault.readFileSync = orig;
    sb.cleanup();
  }
});

test("idea-4055: a saved legacy-sourced died verdict is superseded by a primary PASS of the same run (fires done)", async () => {
  const sb = sandbox();
  const legacy = join(sb.dir, "legacy");
  const orig = fsDefault.readFileSync;
  try {
    mkdirSync(legacy, { mode: 0o700 });
    const mine = suitePaths(sb.tmp);
    const old = suitePaths(legacy);
    const run = FULL(111, { startedAt: NOW - 3 * MIN });
    writeFileSync(mine.last, JSON.stringify({ ...run, finishedAt: NOW + 2000, tests: 7, pass: 7, fail: 0, failingFiles: [] }));
    recordDied(old, run);

    const a = addWatch({ owner: "lead-a", items: [{ kind: "suite" }] }, { home: sb.home, now: NOW - 10 * MIN });
    const ctl = engineFor(sb, { clock: { t: NOW + 3000 }, alive: () => false, legacyTmpdir: legacy });

    // Force a one-tick mixed snapshot where primary/last fails transiently while legacy/last shows the reaped mirror's died record.
    fsDefault.readFileSync = function (f, ...rest) {
      if (String(f) === mine.last) {
        fsDefault.readFileSync = orig;
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      }
      return orig.call(this, f, ...rest);
    };
    await ctl.engine.tick();
    const stalled = ctl.engine.get(a.id);
    assert.equal(stalled.items[0].state, "stalled");
    assert.equal(stalled.items[0].reason, "died");
    assert.equal(stalled.items[0].run?.source, "legacy");
    assert.equal(stalled.firedAt, undefined);

    // Next tick sees the published PASS from primary -> transitions stalled/died -> done, PASS, fired=true.
    ctl.clock.t = NOW + 4000;
    await ctl.engine.tick();
    const done = ctl.engine.get(a.id);
    assert.equal(done.items[0].state, "done");
    assert.equal(done.items[0].phase, "finished");
    assert.equal(done.items[0].reason, undefined);
    assert.equal(done.items[0].run?.source, undefined);
    assert.match(done.items[0].report, /^PASS 7\/7/);
    assert.ok(done.firedAt, "watch set must fire after PASS supersedes legacy died");
    assert.equal(ctl.delivered.filter((d) => /PASS 7\/7/.test(d.text)).length, 1);
  } finally {
    fsDefault.readFileSync = orig;
    sb.cleanup();
  }
});

test("idea-4055: a legacy died verdict stays stalled/died against another legacy record or a still-died primary record", () => {
  const created = NOW - 10 * MIN;
  const startedAt = NOW - 4 * MIN;
  const item = {
    kind: "suite",
    ref: "rn-a",
    phase: "died",
    state: "stalled",
    reason: "died",
    report: "suite holder pid 22 died with no result",
    run: { agentId: "rn-a", pid: 22, startedAt, source: "legacy" },
  };
  const set = { id: "w", createdAt: created, items: [item] };
  const baseCtx = { now: NOW, startedAt: created, agents: new Map(), reports: new Map(), restarts: [], alive: () => false };
  const passSame = FULL(22, { startedAt, finishedAt: NOW - MIN, tests: 5, pass: 5, fail: 0, failingFiles: [] });

  // Still from legacy: must not supersede.
  const fromLegacy = classifyItem(item, set, { ...baseCtx, suite: { result: passSame, lock: null, resultSource: "legacy" } });
  assert.equal(fromLegacy.state, "stalled");
  assert.equal(fromLegacy.reason, "died");

  // Still died in primary: must not supersede.
  const stillDied = classifyItem(item, set, { ...baseCtx, suite: { result: { ...FULL(22, { startedAt }), died: true }, lock: null } });
  assert.equal(stillDied.state, "stalled");
  assert.equal(stillDied.reason, "died");
});

test("idea-4519: pre-upgrade stalled/died without run.source recovers on same-run primary PASS only", () => {
  const created = NOW - 10 * MIN;
  const startedAt = NOW - 4 * MIN;
  const item = {
    kind: "suite",
    ref: "rn-a",
    phase: "died",
    state: "stalled",
    reason: "died",
    report: "suite holder pid 22 died with no result",
    run: { agentId: "rn-a", pid: 22, startedAt },
  };
  const set = { id: "w", createdAt: created, items: [item] };
  const baseCtx = { now: NOW, startedAt: created, agents: new Map(), reports: new Map(), restarts: [], alive: () => false };
  const passSame = FULL(22, { agentId: "rn-a", startedAt, finishedAt: NOW - MIN, tests: 5, pass: 5, fail: 0, failingFiles: [] });

  // Authoritative primary PASS of the same run recovers a pre-upgrade stalled/died item.
  const recovered = classifyItem(item, set, { ...baseCtx, suite: { result: passSame, lock: null, resultSource: "primary" } });
  assert.equal(recovered.state, "done");
  assert.equal(recovered.phase, "finished");
  assert.equal(recovered.reason, undefined);
  assert.equal(recovered.run?.source, undefined);
  assert.match(recovered.report, /^PASS 5\/5/);

  // Same-run primary FAIL must not supersede a pre-upgrade died verdict.
  const failSame = FULL(22, { agentId: "rn-a", startedAt, finishedAt: NOW - MIN, tests: 5, pass: 4, fail: 1, failingFiles: ["a.test.mjs"] });
  const fromFail = classifyItem(item, set, { ...baseCtx, suite: { result: failSame, lock: null, resultSource: "primary" } });
  assert.equal(fromFail.state, "stalled");
  assert.equal(fromFail.reason, "died");

  // Same-run primary record with missing/null fail count must not falsely settle as PASS.
  for (const badFail of [null, undefined]) {
    const unknownFail = FULL(22, { agentId: "rn-a", startedAt, finishedAt: NOW - MIN, tests: 5, pass: 5, fail: badFail, failingFiles: [] });
    const res = classifyItem(item, set, { ...baseCtx, suite: { result: unknownFail, lock: null, resultSource: "primary" } });
    assert.equal(res.state, "stalled");
    assert.equal(res.reason, "died");
  }

  // Same-run legacy PASS must not supersede.
  const fromLegacy = classifyItem(item, set, { ...baseCtx, suite: { result: passSame, lock: null, resultSource: "legacy" } });
  assert.equal(fromLegacy.state, "stalled");
  assert.equal(fromLegacy.reason, "died");

  // Same-run still-died primary record must not supersede.
  const stillDied = classifyItem(item, set, { ...baseCtx, suite: { result: { ...FULL(22, { agentId: "rn-a", startedAt }), died: true }, lock: null, resultSource: "primary" } });
  assert.equal(stillDied.state, "stalled");
  assert.equal(stillDied.reason, "died");

  // Different run (different pid, same startedAt) must not supersede.
  const diffRun = FULL(99, { agentId: "rn-a", startedAt, finishedAt: NOW - MIN, tests: 5, pass: 5, fail: 0, failingFiles: [] });
  const fromDiff = classifyItem(item, set, { ...baseCtx, suite: { result: diffRun, lock: null, resultSource: "primary" } });
  assert.equal(fromDiff.state, "stalled");
  assert.equal(fromDiff.reason, "died");

  // Post-upgrade primary-sourced died verdict stays stalled/died even against a same-run primary PASS.
  const primaryDied = { ...item, run: { ...item.run, source: "primary" } };
  const fromPrimaryDied = classifyItem(primaryDied, { ...set, items: [primaryDied] }, { ...baseCtx, suite: { result: passSame, lock: null, resultSource: "primary" } });
  assert.equal(fromPrimaryDied.state, "stalled");
  assert.equal(fromPrimaryDied.reason, "died");
});

test("idea-4519: pre-upgrade stalled/died saved on disk settles to done PASS after restart when primary PASS is present; new primary died is tagged", async () => {
  const sb = sandbox();
  const legacy = join(sb.dir, "legacy");
  try {
    mkdirSync(legacy, { mode: 0o700 });
    const mine = suitePaths(sb.tmp);
    const old = suitePaths(legacy);
    const run = FULL(111, { agentId: "rn-pre", startedAt: NOW - 3 * MIN });
    writeFileSync(mine.last, JSON.stringify({ ...run, finishedAt: NOW - MIN, tests: 5, pass: 5, fail: 0, failingFiles: [] }));
    recordDied(old, run);

    // Seed an open pre-upgrade watch set whose stalled/died item has no run.source.
    const a = addWatch({ owner: "lead-a", items: [{ kind: "suite" }] }, { home: sb.home, now: NOW - 10 * MIN });
    const regFile = watchesPath({ home: sb.home });
    const doc = JSON.parse(readFileSync(regFile, "utf8"));
    const saved = doc.sets.find((s) => s.id === a.id);
    const stalledAt = iso(NOW - 2 * MIN);
    Object.assign(saved.items[0], {
      phase: "died",
      state: "stalled",
      reason: "died",
      since: stalledAt,
      phaseSince: stalledAt,
      stallFiredAt: stalledAt,
      report: "suite holder pid 111 died with no result",
      run: { agentId: "rn-pre", pid: 111, startedAt: run.startedAt },
    });
    saved.lastPingAt = stalledAt;
    saved.pings = [{ key: "stall-1", at: stalledAt, text: "stalled", attemptedAt: stalledAt, deliveredAt: stalledAt }];
    writeFileSync(regFile, JSON.stringify(doc, null, 2));

    // Fresh engine after restart sees primary PASS and settles the pre-upgrade stalled/died item.
    const ctl = engineFor(sb, { clock: { t: NOW + 1000 }, alive: () => false, legacyTmpdir: legacy });
    await ctl.engine.tick();
    const done = ctl.engine.get(a.id);
    assert.equal(done.items[0].state, "done");
    assert.equal(done.items[0].phase, "finished");
    assert.equal(done.items[0].reason, undefined);
    assert.equal(done.items[0].run?.source, undefined);
    assert.match(done.items[0].report, /^PASS 5\/5/);
    assert.ok(done.firedAt, "watch set fires completion ping after recovery");
    assert.equal(ctl.delivered.filter((d) => /PASS 5\/5/.test(d.text)).length, 1);

    // A new primary-sourced died record is tagged source: "primary".
    const deadRun = FULL(222, { agentId: "rn-dead", startedAt: NOW + 2000 });
    rmSync(old.last, { force: true });
    recordDied(mine, deadRun);
    const b = addWatch({ owner: "lead-b", items: [{ kind: "suite" }] }, { home: sb.home, now: NOW });
    ctl.clock.t = NOW + 3000;
    await ctl.engine.tick();
    const stalled = ctl.engine.get(b.id);
    assert.equal(stalled.items[0].state, "stalled");
    assert.equal(stalled.items[0].reason, "died");
    assert.equal(stalled.items[0].run?.source, "primary");
  } finally {
    sb.cleanup();
  }
});

test("idea-4325: live FIFO ticket behind an active suite reports queued (position N), keeps FIFO order, and completes on PASS", async () => {
  const sb = sandbox();
  try {
    const paths = suitePaths(sb.tmp);
    const writeQ = (recs) => writeFileSync(paths.queue, recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const alive = new Set([100, 200, 300]);
    const clock = { t: NOW };
    const arm = addWatch({ owner: "lead-1", items: [{ kind: "suite", ref: "rn-e7b52158a004" }, { kind: "agent", ref: "w-1" }], stallMin: 15 }, { home: sb.home, now: clock.t });
    const { engine, delivered } = engineFor(sb, { clock, alive: (pid) => alive.has(pid) });
    const item = () => engine.get(arm.id).items[0];

    // Active full suite held by another agent; dead waiter ahead of live waiter (pid 200), our ticket (pid 300) at live position 2.
    writeFileSync(paths.lock, JSON.stringify({ pid: 100, agentId: "rn-holder", startedAt: clock.t - MIN, full: true, files: [] }));
    writeQ([
      { op: "join", id: "dead-1", pid: 999, agentId: "rn-dead", at: clock.t - 5000 },
      { op: "join", id: "live-1", pid: 200, agentId: "rn-ahead", full: false, at: clock.t - 4000 },
      { op: "join", id: "mine", pid: 300, agentId: "rn-e7b52158a004", full: true, at: clock.t - 3000 },
    ]);
    clock.t += MIN;
    await engine.tick();
    assert.equal(item().phase, "queued (position 2)");
    assert.equal(item().state, "waiting");
    assert.equal(delivered.length, 0);

    // Waiter ahead leaves -> our ticket advances to position 1; still waiting within the bounded queue deadline.
    writeQ([
      { op: "join", id: "dead-1", pid: 999, agentId: "rn-dead", at: clock.t - 5000 },
      { op: "join", id: "live-1", pid: 200, agentId: "rn-ahead", full: false, at: clock.t - 4000 },
      { op: "done", id: "live-1" },
      { op: "join", id: "mine", pid: 300, agentId: "rn-e7b52158a004", full: true, at: clock.t - 3000 },
      { op: "beat", id: "mine", at: clock.t + 20 * MIN },
    ]);
    clock.t += 20 * MIN;
    engine.onRunnerEvent(agentEv("w-1", "running"));
    await engine.tick();
    assert.equal(item().phase, "queued (position 1)");
    assert.equal(item().state, "waiting");
    assert.equal(delivered.length, 0, "live queued ticket advancing within queue deadline must not stall");

    // Sibling stalls while our suite is queued -> stall ping prints "queued (position 1)".
    engine.onRunnerEvent(agentEv("w-1", "closed"));
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /suite \(rn-e7b52158a004\): queued \(position 1\)/);

    // Active holder finishes and our queued ticket takes the lock -> running -> PASS completion ping.
    const myRun = { pid: 300, agentId: "rn-e7b52158a004", startedAt: clock.t + 1000, full: true, files: [] };
    writeFileSync(paths.lock, JSON.stringify(myRun));
    rmSync(paths.queue);
    clock.t += 2000;
    await engine.tick();
    assert.equal(item().phase, "running");
    assert.equal(item().state, "waiting");

    finishSlot(paths, myRun, { tests: 10, pass: 10, fail: 0, failingFiles: [] });
    clock.t += 5000;
    await engine.tick();
    assert.equal(item().phase, "finished");
    assert.equal(item().state, "done");
    assert.equal(delivered.length, 2);
    assert.match(delivered[1].text, /suite \(rn-e7b52158a004, pid 300\): done — PASS 10\/10/);
  } finally {
    sb.cleanup();
  }
});

test("idea-4325: wait time behind an active suite does not eat the stall budget; dead, stale, or missing ticket still stalls", async () => {
  const sb = sandbox();
  try {
    const paths = suitePaths(sb.tmp);
    const writeQ = (recs) => writeFileSync(paths.queue, recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const alive = new Set([100, 300]);
    const clock = { t: NOW };
    const arm = addWatch({ owner: "lead-1", items: [{ kind: "suite", ref: "rn-e7b52158a004" }], stallMin: 15 }, { home: sb.home, now: clock.t });
    const { engine, delivered } = engineFor(sb, { clock, alive: (pid) => alive.has(pid) });
    const item = () => engine.get(arm.id).items[0];

    writeFileSync(paths.lock, JSON.stringify({ pid: 100, agentId: "rn-holder", startedAt: clock.t - MIN, full: true, files: [] }));
    writeQ([{ op: "join", id: "mine", pid: 300, agentId: "rn-e7b52158a004", full: true, at: clock.t }]);
    clock.t += 20 * MIN;
    writeQ([{ op: "join", id: "mine", pid: 300, agentId: "rn-e7b52158a004", full: true, at: NOW }, { op: "beat", id: "mine", at: clock.t }]);
    await engine.tick();
    assert.equal(item().phase, "queued (position 1)");
    assert.equal(item().state, "waiting");

    // Stale beat with live pid is skipped by readQueue -> leaves queued (position 1), fresh stall budget starts now.
    clock.t += 3 * MIN; // past QUEUE_BEAT_STALE_MS (120s) without a new beat
    await engine.tick();
    assert.equal(item().phase, "queued");
    assert.equal(item().state, "waiting", "stale beat leaves the queued phase and starts a fresh stall clock");
    assert.equal(delivered.length, 0);

    // Fresh beat restores the live position; then the ticket dies while active suite is still running -> fresh stall budget.
    writeQ([{ op: "join", id: "mine", pid: 300, agentId: "rn-e7b52158a004", full: true, at: NOW }, { op: "beat", id: "mine", at: clock.t }]);
    await engine.tick();
    assert.equal(item().phase, "queued (position 1)");
    assert.equal(item().state, "waiting");

    alive.delete(300);
    clock.t += MIN;
    await engine.tick();
    assert.equal(item().phase, "queued");
    assert.equal(item().state, "waiting", "dead ticket starts a fresh stall clock after leaving queue");
    assert.equal(delivered.length, 0);

    clock.t += 16 * MIN;
    await engine.tick();
    assert.equal(item().state, "stalled");
    assert.equal(item().reason, "not-started");
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /stalled \(not-started\)/);
  } finally {
    sb.cleanup();
  }
});

test("idea-4325: missing ticket, non-full ticket (full:false), legacy ticket omitting full, or no active holder still stalls with not-started", () => {
  const created = NOW;
  const item = { kind: "suite", ref: "rn-e7b52158a004", phase: "queued", phaseSince: iso(created), state: "waiting" };
  const set = { id: "w", createdAt: iso(created), stallMin: 15, items: [item] };
  const base = { now: created + 16 * MIN, startedAt: created, agents: new Map(), reports: new Map(), restarts: [], alive: (pid) => pid === 100 || pid === 300 };
  const holder = { pid: 100, agentId: "rn-other", startedAt: created, full: true, files: [] };

  // Missing ticket behind active holder -> stalled.
  const rMissing = classifyItem(item, set, { ...base, suite: { result: null, lock: holder, queue: [] } });
  assert.deepEqual(rMissing, { phase: "queued", state: "stalled", reason: "not-started" });

  // Dead ticket pid behind active holder -> stalled.
  const rDead = classifyItem(item, set, { ...base, suite: { result: null, lock: holder, queue: [{ id: "q", pid: 999, agentId: "rn-e7b52158a004", full: true, at: created }] } });
  assert.deepEqual(rDead, { phase: "queued", state: "stalled", reason: "not-started" });

  // Explicit non-full ticket behind active holder -> stalled.
  const rPartial = classifyItem(item, set, { ...base, suite: { result: null, lock: holder, queue: [{ id: "q", pid: 300, agentId: "rn-e7b52158a004", full: false, at: created }] } });
  assert.deepEqual(rPartial, { phase: "queued", state: "stalled", reason: "not-started" });

  // Legacy ticket omitting `full` behind active holder -> stalled (may be a targeted run from an older worktree).
  const rLegacy = classifyItem(item, set, { ...base, suite: { result: null, lock: holder, queue: [{ id: "q", pid: 300, agentId: "rn-e7b52158a004", at: created }] } });
  assert.deepEqual(rLegacy, { phase: "queued", state: "stalled", reason: "not-started" });

  // Live ticket with no active holder -> stalled.
  const rNoHolder = classifyItem(item, set, { ...base, suite: { result: null, lock: null, queue: [{ id: "q", pid: 300, agentId: "rn-e7b52158a004", full: true, at: created }] } });
  assert.deepEqual(rNoHolder, { phase: "queued", state: "stalled", reason: "not-started" });

  // Live ticket behind active non-full large-run holder -> queued (position 1).
  const rBehindPartial = classifyItem(item, set, {
    ...base,
    suite: { result: null, lock: { ...holder, full: false }, queue: [{ id: "q", pid: 300, agentId: "rn-e7b52158a004", full: true, at: created }] },
  });
  assert.deepEqual(rBehindPartial, { phase: "queued (position 1)", phaseSince: iso(base.now), state: "waiting" });
});

test("idea-4325 H1: live ticket stuck at position 1 with rotating non-queue holders stalls with queue-stalled and still completes on PASS", async () => {
  const sb = sandbox();
  try {
    const paths = suitePaths(sb.tmp);
    const writeQ = (recs) => writeFileSync(paths.queue, recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const alive = new Set([300]);
    const clock = { t: NOW };
    const arm = addWatch({ owner: "lead-1", items: [{ kind: "suite", ref: "rn-starved" }], stallMin: 15 }, { home: sb.home, now: clock.t });
    const { engine, delivered } = engineFor(sb, { clock, alive: (pid) => alive.has(pid) });
    const item = () => engine.get(arm.id).items[0];

    let holderPid = 100;
    const setRotatingHolder = () => {
      holderPid += 1;
      alive.add(holderPid);
      writeFileSync(paths.lock, JSON.stringify({ pid: holderPid, agentId: `rn-barge-${holderPid}`, startedAt: clock.t, full: true, files: [] }));
      writeQ([
        { op: "join", id: "mine", pid: 300, agentId: "rn-starved", full: true, at: NOW },
        { op: "beat", id: "mine", at: clock.t },
      ]);
    };

    // Simulate a 2-hour run where every tick sees a different holder and the head's heartbeat stays fresh.
    setRotatingHolder();
    await engine.tick();
    assert.equal(item().phase, "queued (position 1)");
    assert.equal(item().state, "waiting");

    for (let elapsed = 5; elapsed <= 120; elapsed += 5) {
      clock.t = NOW + elapsed * MIN;
      setRotatingHolder();
      await engine.tick();
      if (elapsed <= 15) {
        assert.equal(item().state, "waiting", `at +${elapsed}m still inside stallMin`);
        assert.equal(delivered.length, 0);
      } else {
        assert.equal(item().phase, "queued (position 1)");
        assert.equal(item().state, "stalled", `at +${elapsed}m must stall`);
        assert.equal(item().reason, "queue-stalled");
        assert.equal(delivered.length, 1, "exactly one stall ping over the 2h run");
      }
    }
    assert.match(delivered[0].text, /stalled \(queue-stalled\)/);
    assert.match(delivered[0].text, /STALLED \(queue-stalled\)/);

    // Watch stays armed: if the ticket eventually runs and passes, completion still fires.
    const myRun = { pid: 300, agentId: "rn-starved", startedAt: clock.t + 1000, full: true, files: [] };
    writeFileSync(paths.lock, JSON.stringify(myRun));
    rmSync(paths.queue);
    clock.t += 2000;
    await engine.tick();
    assert.equal(item().phase, "running");
    assert.equal(item().state, "waiting");

    finishSlot(paths, myRun, { tests: 4, pass: 4, fail: 0, failingFiles: [] });
    clock.t += 5000;
    await engine.tick();
    assert.equal(item().state, "done");
    assert.equal(delivered.length, 2);
    assert.match(delivered[1].text, /PASS 4\/4/);
  } finally {
    sb.cleanup();
  }
});

test("idea-4325 H1: live ticket oscillating between queue positions stalls once enqueue age exceeds 2 * stallMin", async () => {
  const sb = sandbox();
  try {
    const paths = suitePaths(sb.tmp);
    const writeQ = (recs) => writeFileSync(paths.queue, recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const alive = new Set([100, 200, 300]);
    const clock = { t: NOW };
    const arm = addWatch({ owner: "lead-1", items: [{ kind: "suite", ref: "rn-osc" }], stallMin: 15 }, { home: sb.home, now: clock.t });
    const { engine, delivered } = engineFor(sb, { clock, alive: (pid) => alive.has(pid) });
    const item = () => engine.get(arm.id).items[0];

    writeFileSync(paths.lock, JSON.stringify({ pid: 100, agentId: "rn-holder", startedAt: NOW, full: true, files: [] }));
    const writePos = (pos2) => {
      const ahead = pos2 ? [{ op: "join", id: "ahead", pid: 200, agentId: "rn-ahead", full: true, at: NOW - 1000 }, { op: "beat", id: "ahead", at: clock.t }] : [];
      writeQ([
        ...ahead,
        { op: "join", id: "mine", pid: 300, agentId: "rn-osc", full: true, at: NOW },
        { op: "beat", id: "mine", at: clock.t },
      ]);
    };

    writePos(true);
    await engine.tick();
    assert.equal(item().phase, "queued (position 2)");
    assert.equal(item().state, "waiting");

    for (const [elapsed, pos2] of [[10, false], [20, true], [30, false]]) {
      clock.t = NOW + elapsed * MIN;
      writePos(pos2);
      await engine.tick();
      assert.equal(item().phase, pos2 ? "queued (position 2)" : "queued (position 1)");
      assert.equal(item().state, "waiting", `at +${elapsed}m within 2 * stallMin`);
      assert.equal(delivered.length, 0);
    }

    clock.t = NOW + 31 * MIN;
    writePos(true);
    await engine.tick();
    assert.equal(item().phase, "queued (position 2)");
    assert.equal(item().state, "stalled");
    assert.equal(item().reason, "queue-stalled");
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /stalled \(queue-stalled\)/);
  } finally {
    sb.cleanup();
  }
});

test("idea-4325 M1: pre-change ticket omitting full does not suppress not-started behind an active holder", async () => {
  const sb = sandbox();
  try {
    const paths = suitePaths(sb.tmp);
    const alive = new Set([100, 300]);
    const clock = { t: NOW };
    const arm = addWatch({ owner: "lead-1", items: [{ kind: "suite", ref: "rn-legacy" }], stallMin: 15 }, { home: sb.home, now: clock.t });
    const { engine, delivered } = engineFor(sb, { clock, alive: (pid) => alive.has(pid) });
    const item = () => engine.get(arm.id).items[0];

    writeFileSync(paths.lock, JSON.stringify({ pid: 100, agentId: "rn-holder", startedAt: NOW, full: true, files: [] }));
    writeFileSync(paths.queue, JSON.stringify({ op: "join", id: "legacy", pid: 300, agentId: "rn-legacy", at: NOW }) + "\n");
    await engine.tick();
    assert.equal(item().phase, "queued");
    assert.equal(item().state, "waiting");

    clock.t = NOW + 16 * MIN;
    writeFileSync(paths.queue, [
      { op: "join", id: "legacy", pid: 300, agentId: "rn-legacy", at: NOW },
      { op: "beat", id: "legacy", at: clock.t },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    await engine.tick();
    assert.equal(item().phase, "queued");
    assert.equal(item().state, "stalled");
    assert.equal(item().reason, "not-started");
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /stalled \(not-started\)/);
  } finally {
    sb.cleanup();
  }
});
