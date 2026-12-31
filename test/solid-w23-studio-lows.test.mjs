import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as scheduler from "../server/studio-scheduler.mjs";
import { checkStudioSpawnGate } from "../server/studio-allocator.mjs";
import { assertStudioSpawn } from "../server/spawn-route.mjs";
import { authorizeProposalBuild, upsertProposal } from "../server/proposals.mjs";
import { removeWave } from "../server/wave-loop.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { getLocalToken } from "../server/auth.mjs";
import { waveFixture, WAVE_PROJECT } from "../scripts/wave-loop-scenario.mjs";

const owner = { kind: "owner", id: "owner" };

function setupTeams(teams) {
  const dir = mkdtempSync(join(tmpdir(), "vs-studio-lows-"));
  const homeDir = join(dir, "home");
  const rootDir = join(dir, "root");
  const baseDir = join(dir, "base");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(baseDir, { recursive: true });
  writeFileSync(join(homeDir, "teams.json"), JSON.stringify({ teams }));
  return { dir, homeDir, rootDir, baseDir, appendLog() {} };
}

function stateFileOf(opts) {
  return join(opts.homeDir, "studio-scheduler", "state.json");
}

function editState(opts, fn) {
  const file = stateFileOf(opts);
  const st = JSON.parse(readFileSync(file, "utf8"));
  fn(st);
  writeFileSync(file, JSON.stringify(st, null, 2) + "\n");
}

test("M1: NO_STUDIO_SLOT never leaks another Squad's workId, title, project or lane", async () => {
  const opts = setupTeams([
    { id: "alpha", lanes: [{ id: "a1" }] },
    { id: "secretco", lanes: [{ id: "deals" }] },
  ]);
  const promise = {
    kind: "deliver",
    direction: "Ship alpha work",
    accountableLead: "a1",
    acceptanceScene: "preview",
    completionCondition: "Alpha ships",
    spendingLimit: { maxUsd: 10 },
  };
  await upsertProposal("alpha", "a1", { title: "Alpha", id: "prop-alpha-1", promise }, owner, opts.rootDir, opts.baseDir);
  await authorizeProposalBuild("alpha", "a1", { proposalId: "prop-alpha-1", revision: 1 }, owner, opts.rootDir, opts.baseDir);

  const secret = await scheduler.createWork({
    project: "secretco",
    lane: "deals",
    kind: "deliver",
    nextAction: "SECRET acquisition of Foo Corp",
    state: "active",
  }, opts);
  editState(opts, st => {
    st.config = { ...(st.config ?? {}), deliverSlots: 1, maxDeliverPerProject: 1 };
    st.slots = [secret.workId];
  });

  const gate = checkStudioSpawnGate({
    ...opts,
    team: "alpha",
    lane: "a1",
    role: "worker",
    profile: "Implement",
    promiseRef: "proposal:prop-alpha-1",
  });
  assert.equal(gate.allowed, false);
  assert.equal(gate.code, "NO_STUDIO_SLOT");
  assert.equal(gate.holders.length, 0, `expected no foreign holders, got ${JSON.stringify(gate.holders)}`);
  const text = `${gate.detail ?? ""}\n${gate.hint ?? ""}`;
  for (const leaked of [secret.workId, "SECRET acquisition of Foo Corp", "secretco", "deals"]) {
    assert.equal(text.includes(leaked), false, `expected refusal text not to leak ${JSON.stringify(leaked)}: ${text}`);
  }
  assert.match(String(gate.detail ?? ""), /1 slot/);
  assert.match(String(gate.detail ?? ""), /other Squad/i);

  assert.throws(
    () => assertStudioSpawn({
      ...opts,
      team: "alpha",
      lane: "a1",
      role: "worker",
      profile: "Implement",
      promiseRef: "proposal:prop-alpha-1",
    }),
    err => err?.code === "NO_STUDIO_SLOT" &&
      !err.message.includes(secret.workId) &&
      !err.message.includes("secretco") &&
      !err.message.includes("SECRET acquisition of Foo Corp"),
  );

  // Mixed case: alpha holds 1 slot, secretco holds 1 slot (deliverSlots=2, maxDeliverPerProject=2).
  editState(opts, st => {
    st.config = { ...(st.config ?? {}), deliverSlots: 2, maxDeliverPerProject: 2 };
    st.slots = [secret.workId];
  });
  const own = await scheduler.createWork({
    project: "alpha",
    lane: "a1",
    kind: "deliver",
    nextAction: "Alpha own active work",
    state: "active",
  }, opts);
  editState(opts, st => {
    st.slots = [secret.workId, own.workId];
  });
  const mixed = checkStudioSpawnGate({
    ...opts,
    team: "alpha",
    lane: "a1",
    role: "kick",
    workId: "wrk_missing_alpha",
  });
  assert.equal(mixed.allowed, false);
  assert.equal(mixed.code, "NO_STUDIO_SLOT");
  assert.deepEqual(mixed.holders.map(h => h.workId), [own.workId]);
  assert.match(String(mixed.detail ?? ""), new RegExp(own.workId));
  assert.match(String(mixed.detail ?? ""), /1 slot/);
  assert.equal(`${mixed.detail ?? ""}\n${mixed.hint ?? ""}`.includes(secret.workId), false);
  assert.equal(`${mixed.detail ?? ""}\n${mixed.hint ?? ""}`.includes("SECRET acquisition"), false);

  // `else` branch (not capFull, no blocked row, secretco holds an active slot, alpha holds none).
  editState(opts, st => {
    st.config = { ...(st.config ?? {}), deliverSlots: 3, maxDeliverPerProject: 2 };
    st.work[own.workId].state = "queued";
    st.slots = [secret.workId];
  });
  const elseGate = checkStudioSpawnGate({
    ...opts,
    team: "alpha",
    lane: "a1",
    role: "worker",
    profile: "Implement",
    workId: "wrk_not_present",
  });
  assert.equal(elseGate.allowed, false);
  assert.equal(elseGate.code, "NO_STUDIO_SLOT");
  assert.equal(elseGate.holders.length, 0);
  assert.equal(`${elseGate.detail ?? ""}\n${elseGate.hint ?? ""}`.includes(secret.workId), false);
  assert.equal(`${elseGate.detail ?? ""}\n${elseGate.hint ?? ""}`.includes("secretco"), false);
  assert.match(String(elseGate.detail ?? ""), /1 slot/);
});

test("M2: closeWork treats an open attempt missing from a stale listAgents snapshot as running", async () => {
  const opts = setupTeams([{ id: "vibesquad", lanes: [{ id: "desk" }] }]);
  const w = await scheduler.createWork({
    project: "vibesquad",
    lane: "desk",
    kind: "deliver",
    nextAction: "Work with late-starting attempt",
    state: "active",
  }, opts);

  // Simulate the race: listAgents returns [] right before the attempt is written to state.
  const racingBackend = {
    async listAgents() {
      editState(opts, st => {
        st.work[w.workId].dispatch = {
          attempts: [{ id: "att-race-1", agentId: "rn-just-started", profile: "Implement" }],
        };
      });
      return [];
    },
  };

  await assert.rejects(
    () => scheduler.closeWork(w.workId, { reason: "superseded" }, { ...opts, backend: racingBackend }),
    err => err?.code === "WORK_RUNNING" &&
      err?.status === 409 &&
      err.message.includes("att-race-1") &&
      err.message.includes("reset-dispatch"),
  );
  assert.equal(scheduler.getWork(w.workId, opts).state, "active");

  // Agent present in listAgents with status "initializing" or "idle" still blocks when attempt is open.
  for (const status of ["initializing", "idle"]) {
    const backend = {
      async listAgents() {
        return [{ id: "rn-just-started", status, archivedAt: null, labels: { "vs.work-id": w.workId } }];
      },
    };
    await assert.rejects(
      () => scheduler.closeWork(w.workId, { reason: "superseded" }, { ...opts, backend }),
      err => err?.code === "WORK_RUNNING" && err?.status === 409,
      `expected open attempt with agent status=${status} to refuse closeWork`,
    );
  }

  // Ended agent (archived or error or closed non-resumable) allows closing even with an open attempt.
  const endedBackend = {
    async listAgents() {
      return [{ id: "rn-just-started", status: "closed", resumable: false, archivedAt: null, labels: { "vs.work-id": w.workId } }];
    },
  };
  const closed = await scheduler.closeWork(w.workId, { reason: "superseded" }, { ...opts, backend: endedBackend });
  assert.equal(closed.state, "done");
  assert.equal(closed.retired?.outcome, "retired");
});

test("M2/M1: closeWork and removeWave see archived agents via includeArchived while running/initializing still refuse", async (t) => {
  const opts = setupTeams([{ id: "vibesquad", lanes: [{ id: "desk" }] }]);
  const w = await scheduler.createWork({
    project: "vibesquad",
    lane: "desk",
    kind: "deliver",
    nextAction: "Needs-owner work with archived open attempt",
  }, opts);
  await scheduler.retireWork(w.workId, { outcome: "needs-owner", reason: "RETRY_CAP" }, opts);
  editState(opts, st => {
    st.work[w.workId].dispatch = {
      attempts: [{ id: "att-arch-1", agentId: "rn-arch-1", profile: "Implement" }],
    };
  });

  const makeFilteringBackend = (rows) => {
    const calls = [];
    return {
      calls,
      async listAgents(q) {
        calls.push(q ?? null);
        return rows.filter(a => q?.filter?.includeArchived || !a.archivedAt);
      },
    };
  };

  // Archived agent hidden from default listAgents() must still let closeWork succeed in one step.
  const archBackend = makeFilteringBackend([
    { id: "rn-arch-1", status: "closed", archivedAt: "2026-12-26T00:00:00Z", labels: { "vs.work-id": w.workId } },
  ]);
  const closed = await scheduler.closeWork(w.workId, { reason: "superseded" }, { ...opts, backend: archBackend });
  assert.equal(closed.state, "done");
  assert.equal(archBackend.calls[0]?.filter?.includeArchived, true);
  assert.equal(archBackend.calls[0]?.filter?.includeBackground, true);

  // Running or initializing agent must still refuse closeWork.
  for (const status of ["running", "initializing"]) {
    const liveOpts = setupTeams([{ id: "vibesquad", lanes: [{ id: "desk" }] }]);
    const wLive = await scheduler.createWork({
      project: "vibesquad",
      lane: "desk",
      kind: "deliver",
      nextAction: `Live ${status} work`,
      state: "active",
    }, liveOpts);
    editState(liveOpts, st => {
      st.work[wLive.workId].dispatch = {
        attempts: [{ id: `att-${status}`, agentId: `rn-${status}`, profile: "Implement" }],
      };
    });
    const liveBackend = makeFilteringBackend([
      { id: `rn-${status}`, status, archivedAt: null, labels: { "vs.work-id": wLive.workId } },
    ]);
    await assert.rejects(
      () => scheduler.closeWork(wLive.workId, { reason: "superseded" }, { ...liveOpts, backend: liveBackend }),
      err => err?.code === "WORK_RUNNING" && err?.status === 409,
    );
  }

  // removeWave must also pass includeArchived/includeBackground so archived open attempts close in one step.
  const f = await waveFixture(t);
  await f.create();
  const wave = f.wave();
  const ww = await scheduler.createWork({
    project: WAVE_PROJECT,
    lane: wave.lane,
    kind: "deliver",
    waveRef: `wave:${wave.wave}/${wave.units[0].id}`,
    nextAction: "Wave unit with archived attempt",
  }, f.opts);
  await scheduler.retireWork(ww.workId, { outcome: "needs-owner", reason: "RETRY_CAP" }, f.opts);
  editState(f.opts, st => {
    st.work[ww.workId].dispatch = {
      attempts: [{ id: "att-wave-arch", agentId: "rn-wave-arch", profile: "Implement" }],
    };
  });
  const waveArchBackend = makeFilteringBackend([
    { id: "rn-wave-arch", status: "closed", archivedAt: "2026-12-26T00:00:00Z", labels: { "vs.work-id": ww.workId } },
  ]);
  const removed = await removeWave(WAVE_PROJECT, { ...f.opts, backend: waveArchBackend });
  assert.equal(removed.ok, true);
  assert.ok(removed.retiredWorkIds.includes(ww.workId));
  assert.equal(waveArchBackend.calls[0]?.filter?.includeArchived, true);
  assert.equal(waveArchBackend.calls[0]?.filter?.includeBackground, true);
});

test("M2: closeWork refuses a label-matched agent in initializing status", async () => {
  const opts = setupTeams([{ id: "vibesquad", lanes: [{ id: "desk" }] }]);
  const w = await scheduler.createWork({
    project: "vibesquad",
    lane: "desk",
    kind: "deliver",
    nextAction: "Work with initializing worker",
    state: "active",
  }, opts);
  const backend = {
    async listAgents() {
      return [{ id: "rn-init-1", status: "initializing", archivedAt: null, labels: { "vs.work-id": w.workId } }];
    },
  };
  await assert.rejects(
    () => scheduler.closeWork(w.workId, { reason: "superseded" }, { ...opts, backend }),
    err => err?.code === "WORK_RUNNING" && err?.status === 409,
  );
});

test("L1: HTTP wave remove passes backend for live-agent check and writes no kept file when locked check throws", async t => {
  const f = await waveFixture(t);
  await f.create();
  const wave = f.wave();
  const w = await scheduler.createWork({
    project: WAVE_PROJECT,
    lane: wave.lane,
    kind: "deliver",
    waveRef: `wave:${wave.wave}/${wave.units[0].id}`,
    nextAction: "Wave unit work",
    state: "active",
  }, f.opts);

  writeFileSync(join(f.homeDir, "local-token"), getLocalToken() + "\n", { mode: 0o600 });
  let agents = [{ id: "rn-wave-label", status: "running", archivedAt: null, labels: { "vs.work-id": w.workId } }];
  const api = createVibesquadMiddleware(f.repo, {
    homeDir: f.homeDir,
    backend: {
      listAgents: async (q) => agents.filter(a => q?.filter?.includeArchived || !a.archivedAt),
      hookHost: async () => true,
    },
    verifyAgent: async ({ id }) => ({ id, team: WAVE_PROJECT, lane: wave.lane, role: "lead" }),
    authorizePromiseFn: f.opts.authorizePromiseFn,
    waveBackend: f.opts.waveBackend,
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  const postRemove = () => fetch(`http://127.0.0.1:${port}/__vibesquad/scheduler/waves/${WAVE_PROJECT}/remove`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-vibesquad-token": getLocalToken() },
    body: "{}",
  });

  // 1) Live label-only agent (no open attempt) must refuse HTTP remove with 409 WORK_RUNNING.
  const r1 = await postRemove();
  assert.equal(r1.status, 409, `expected 409 WORK_RUNNING, got ${r1.status}`);
  const b1 = await r1.json();
  assert.equal(b1.code, "WORK_RUNNING");
  assert.match(String(b1.error ?? ""), /has a running agent/i);
  assert.ok(f.wave(), "wave must stay when remove is refused");

  // 2) Stale open attempt whose agent is archived/ended in backend must NOT refuse HTTP remove.
  editState(f.opts, st => {
    st.work[w.workId].dispatch = {
      attempts: [{ id: "att-stale-1", agentId: "rn-wave-dead", profile: "Implement" }],
    };
  });
  agents = [{ id: "rn-wave-dead", status: "closed", archivedAt: "2026-12-26T00:00:00Z", labels: { "vs.work-id": w.workId } }];
  const r2 = await postRemove();
  assert.equal(r2.status, 200, `expected 200 after agent ended, got ${r2.status}`);
  const b2 = await r2.json();
  assert.equal(b2.ok, true);
  assert.ok(b2.retiredWorkIds.includes(w.workId));

  // 3) Second check inside updateWaveState throwing WORK_RUNNING must not write a .removed-*.json file.
  const f2 = await waveFixture(t);
  await f2.create();
  const w2 = await scheduler.createWork({
    project: WAVE_PROJECT,
    lane: f2.wave().lane,
    kind: "deliver",
    waveRef: `wave:${f2.wave().wave}/${f2.wave().units[0].id}`,
    nextAction: "Racing wave unit work",
    state: "active",
  }, f2.opts);
  const waveDir = join(f2.homeDir, "studio-scheduler", "waves");
  await assert.rejects(
    () => removeWave(WAVE_PROJECT, {
      ...f2.opts,
      backend: { listAgents: async () => [] },
      waveHooks: {
        afterLaneClose() {
          editState(f2.opts, st => {
            st.work[w2.workId].dispatch = {
              attempts: [{ id: "att-mid-remove", agentId: "rn-mid-remove", profile: "Implement" }],
            };
          });
        },
      },
    }),
    err => err?.code === "WORK_RUNNING" && err?.status === 409,
  );
  let removedFiles = [];
  try {
    removedFiles = readdirSync(waveDir).filter(n => n.includes(".removed-"));
  } catch { /* dir may not even exist */ }
  assert.deepEqual(removedFiles, [], `expected no .removed-*.json file when remove failed inside lock, got ${JSON.stringify(removedFiles)}`);
  assert.ok(f2.wave(), "wave must remain when second check throws");
});

test("L2: proposal path with no active/blocked row enforces prior promise spend cap even without state.slots", async () => {
  const opts = setupTeams([{ id: "vibesquad", lanes: [{ id: "desk" }] }]);
  const promise = {
    kind: "deliver",
    direction: "Ship L2 spend check",
    accountableLead: "desk",
    acceptanceScene: "preview",
    completionCondition: "Cap holds across closed rows",
    spendingLimit: { maxUsd: 10 },
  };
  await upsertProposal("vibesquad", "desk", { title: "L2", id: "prop-l2-cap", promise }, owner, opts.rootDir, opts.baseDir);
  await authorizeProposalBuild("vibesquad", "desk", { proposalId: "prop-l2-cap", revision: 1 }, owner, opts.rootDir, opts.baseDir);

  const old = await scheduler.createWork({
    project: "vibesquad",
    lane: "desk",
    kind: "deliver",
    promiseRef: "proposal:prop-l2-cap",
    nextAction: "Prior spent row",
  }, opts);
  await scheduler.retireWork(old.workId, { outcome: "parked", reason: "PROMISE_UNAUTHORIZED" }, opts);
  editState(opts, st => {
    st.work[old.workId].spend = { units: 1, tokens: 1000, usd: 25, minutes: 5 };
    delete st.slots; // unmask L2 when state.slots is not populated
  });

  const gate = checkStudioSpawnGate({
    ...opts,
    team: "vibesquad",
    lane: "desk",
    role: "worker",
    profile: "Implement",
    promiseRef: "proposal:prop-l2-cap",
  });
  assert.equal(gate.allowed, false);
  assert.equal(gate.code, "SPEND_CAP", `expected SPEND_CAP, got ${JSON.stringify(gate)}`);
});

test("L3: refusal hints mark owner-only verbs and closeWork is idempotent when listAgents fails on a done row", async () => {
  const opts = setupTeams([{ id: "vibesquad", lanes: [{ id: "desk" }] }]);
  const held = await scheduler.createWork({
    project: "vibesquad",
    lane: "desk",
    kind: "deliver",
    nextAction: "Held work",
  }, opts);
  await scheduler.holdHere({ workId: held.workId }, opts);
  const gateHeld = checkStudioSpawnGate({
    ...opts,
    team: "vibesquad",
    lane: "desk",
    role: "worker",
    profile: "Implement",
    workId: held.workId,
  });
  assert.equal(gateHeld.allowed, false);
  assert.equal(gateHeld.code, "NO_STUDIO_SLOT");
  assert.match(String(gateHeld.hint ?? ""), /Overlord\/scheduler/i);
  assert.doesNotMatch(String(gateHeld.hint ?? ""), /\bowner\b/i);
  assert.match(String(gateHeld.hint ?? ""), /unhold/);
  assert.match(String(gateHeld.hint ?? ""), /close/);

  const doneWork = await scheduler.createWork({
    project: "vibesquad",
    lane: "desk",
    kind: "deliver",
    nextAction: "Already done work",
  }, opts);
  await scheduler.closeWork(doneWork.workId, { reason: "superseded" }, opts);

  const failingBackend = {
    async listAgents() {
      throw new Error("runner unreachable");
    },
  };
  const again = await scheduler.closeWork(doneWork.workId, { reason: "superseded" }, { ...opts, backend: failingBackend });
  assert.equal(again.state, "done");
});

test("H1: a parked RETRY_CAP wave row leaves an unrelated idle-lane kick allowed", async () => {
  const opts = setupTeams([{ id: "vibesquad", lanes: [{ id: "feature-wave" }] }]);
  const w = await scheduler.createWork({
    project: "vibesquad",
    lane: "feature-wave",
    kind: "deliver",
    waveRef: "wave:w1/u1",
    nextAction: "Wave unit stuck at RETRY_CAP",
  }, opts);
  await scheduler.retireWork(w.workId, { outcome: "parked", reason: "RETRY_CAP" }, opts);

  const gate = checkStudioSpawnGate({
    ...opts,
    team: "vibesquad",
    lane: "feature-wave",
    role: "kick",
  });
  assert.equal(gate.allowed, true, `expected unrelated kick allowed with parked RETRY_CAP row, got ${JSON.stringify(gate)}`);
});

test("archived + active (running/initializing) refuses closeWork and removeWave via attempt or label until turn ends", async (t) => {
  const archivedAt = "2026-12-26T12:00:00Z";

  for (const activeStatus of ["running", "initializing"]) {
    for (const via of ["attempt", "label"]) {
      // closeWork
      const opts = setupTeams([{ id: "vibesquad", lanes: [{ id: "desk" }] }]);
      const w = await scheduler.createWork({
        project: "vibesquad",
        lane: "desk",
        kind: "deliver",
        nextAction: `closeWork archived+${activeStatus} via ${via}`,
        state: "active",
      }, opts);
      if (via === "attempt") {
        editState(opts, st => {
          st.work[w.workId].dispatch = {
            attempts: [{ id: `att-cw-${activeStatus}`, agentId: `rn-cw-${activeStatus}`, profile: "Implement" }],
          };
        });
      }
      let agent = {
        id: `rn-cw-${activeStatus}`,
        status: activeStatus,
        archivedAt,
        labels: via === "label" ? { "vs.work-id": w.workId } : {},
      };
      const backend = {
        async listAgents(q) {
          return [agent].filter(a => q?.filter?.includeArchived || !a.archivedAt);
        },
      };
      await assert.rejects(
        () => scheduler.closeWork(w.workId, { reason: "superseded" }, { ...opts, backend }),
        err => err?.code === "WORK_RUNNING" && err?.status === 409,
        `expected closeWork to refuse archived+${activeStatus} via ${via}`,
      );
      assert.equal(scheduler.getWork(w.workId, opts).state, "active");

      // Same row closes normally once the archived agent's turn ends (idle or closed).
      agent = { ...agent, status: via === "attempt" ? "closed" : "idle" };
      const closed = await scheduler.closeWork(w.workId, { reason: "superseded" }, { ...opts, backend });
      assert.equal(closed.state, "done");

      // removeWave
      const f = await waveFixture(t);
      await f.create();
      const wave = f.wave();
      const ww = await scheduler.createWork({
        project: WAVE_PROJECT,
        lane: wave.lane,
        kind: "deliver",
        waveRef: `wave:${wave.wave}/${wave.units[0].id}`,
        nextAction: `removeWave archived+${activeStatus} via ${via}`,
        state: "active",
      }, f.opts);
      if (via === "attempt") {
        editState(f.opts, st => {
          st.work[ww.workId].dispatch = {
            attempts: [{ id: `att-rw-${activeStatus}`, agentId: `rn-rw-${activeStatus}`, profile: "Implement" }],
          };
        });
      }
      let waveAgent = {
        id: `rn-rw-${activeStatus}`,
        status: activeStatus,
        archivedAt,
        labels: via === "label" ? { "vs.work-id": ww.workId } : {},
      };
      const waveBackend = {
        async listAgents(q) {
          return [waveAgent].filter(a => q?.filter?.includeArchived || !a.archivedAt);
        },
      };
      await assert.rejects(
        () => removeWave(WAVE_PROJECT, { ...f.opts, backend: waveBackend }),
        err => err?.code === "WORK_RUNNING" && err?.status === 409,
        `expected removeWave to refuse archived+${activeStatus} via ${via}`,
      );
      assert.ok(f.wave());
      assert.equal(scheduler.getWork(ww.workId, f.opts).state, "active");

      // Same wave row removes normally once the archived agent's turn ends.
      waveAgent = { ...waveAgent, status: via === "attempt" ? "idle" : "closed" };
      const removed = await removeWave(WAVE_PROJECT, { ...f.opts, backend: waveBackend });
      assert.equal(removed.ok, true);
      assert.ok(removed.retiredWorkIds.includes(ww.workId));
    }
  }
});

test("archived + idle or closed closes in one step; unarchived lost+resumable still refuses", async (t) => {
  const archivedAt = "2026-12-26T12:00:00Z";

  for (const endedStatus of ["idle", "closed"]) {
    const opts = setupTeams([{ id: "vibesquad", lanes: [{ id: "desk" }] }]);
    const w = await scheduler.createWork({
      project: "vibesquad",
      lane: "desk",
      kind: "deliver",
      nextAction: `closeWork archived+${endedStatus}`,
    }, opts);
    editState(opts, st => {
      st.work[w.workId].dispatch = {
        attempts: [{ id: `att-end-${endedStatus}`, agentId: `rn-end-${endedStatus}`, profile: "Implement" }],
      };
    });
    const backend = {
      async listAgents(q) {
        const rows = [{ id: `rn-end-${endedStatus}`, status: endedStatus, archivedAt, labels: { "vs.work-id": w.workId } }];
        return rows.filter(a => q?.filter?.includeArchived || !a.archivedAt);
      },
    };
    const closed = await scheduler.closeWork(w.workId, { reason: "superseded" }, { ...opts, backend });
    assert.equal(closed.state, "done");

    const f = await waveFixture(t);
    await f.create();
    const wave = f.wave();
    const ww = await scheduler.createWork({
      project: WAVE_PROJECT,
      lane: wave.lane,
      kind: "deliver",
      waveRef: `wave:${wave.wave}/${wave.units[0].id}`,
      nextAction: `removeWave archived+${endedStatus}`,
    }, f.opts);
    editState(f.opts, st => {
      st.work[ww.workId].dispatch = {
        attempts: [{ id: `att-wend-${endedStatus}`, agentId: `rn-wend-${endedStatus}`, profile: "Implement" }],
      };
    });
    const waveBackend = {
      async listAgents(q) {
        const rows = [{ id: `rn-wend-${endedStatus}`, status: endedStatus, archivedAt, labels: { "vs.work-id": ww.workId } }];
        return rows.filter(a => q?.filter?.includeArchived || !a.archivedAt);
      },
    };
    const removed = await removeWave(WAVE_PROJECT, { ...f.opts, backend: waveBackend });
    assert.equal(removed.ok, true);
    assert.ok(removed.retiredWorkIds.includes(ww.workId));
  }

  // Unarchived lost-but-resumable agent (both toAgent's closed+lost and raw lost) still refuses.
  for (const agentShape of [
    { status: "closed", lost: true, resumable: true, archivedAt: null },
    { status: "lost", resumable: true, archivedAt: null },
  ]) {
    const opts = setupTeams([{ id: "vibesquad", lanes: [{ id: "desk" }] }]);
    const w = await scheduler.createWork({
      project: "vibesquad",
      lane: "desk",
      kind: "deliver",
      nextAction: `resumable ${agentShape.status}`,
      state: "active",
    }, opts);
    editState(opts, st => {
      st.work[w.workId].dispatch = {
        attempts: [{ id: "att-lost-res", agentId: "rn-lost-res", profile: "Implement" }],
      };
    });
    const backend = {
      async listAgents() {
        return [{ id: "rn-lost-res", ...agentShape, labels: { "vs.work-id": w.workId } }];
      },
    };
    await assert.rejects(
      () => scheduler.closeWork(w.workId, { reason: "superseded" }, { ...opts, backend }),
      err => err?.code === "WORK_RUNNING" && err?.status === 409,
    );

    const f = await waveFixture(t);
    await f.create();
    const wave = f.wave();
    const ww = await scheduler.createWork({
      project: WAVE_PROJECT,
      lane: wave.lane,
      kind: "deliver",
      waveRef: `wave:${wave.wave}/${wave.units[0].id}`,
      nextAction: `wave resumable ${agentShape.status}`,
      state: "active",
    }, f.opts);
    editState(f.opts, st => {
      st.work[ww.workId].dispatch = {
        attempts: [{ id: "att-wlost-res", agentId: "rn-wlost-res", profile: "Implement" }],
      };
    });
    const waveBackend = {
      async listAgents() {
        return [{ id: "rn-wlost-res", ...agentShape, labels: { "vs.work-id": ww.workId } }];
      },
    };
    await assert.rejects(
      () => removeWave(WAVE_PROJECT, { ...f.opts, backend: waveBackend }),
      err => err?.code === "WORK_RUNNING" && err?.status === 409,
    );
  }
});
