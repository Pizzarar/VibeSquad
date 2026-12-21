import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWork, holdHere, readSchedulerState, setProjectPosture } from "../server/studio-scheduler.mjs";
import { allocateSlots, checkStudioSpawnGate, recordWorkSpend, setStudioCaps } from "../server/studio-allocator.mjs";
import { authorizeProposalBuild, upsertProposal } from "../server/proposals.mjs";
import { WRITER_ROLES } from "../server/role-route.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { callTool, createContext } from "../server/mcp/tools.mjs";

const team = "studio", lane = "central", promiseRef = "proposal:p";
const teams = [{ id: team, lanes: [{ id: lane, hub: true }, { id: team }] }];
const owner = { kind: "owner", id: "owner-1" };
const promise = { kind: "deliver", direction: "ship", accountableLead: lane,
  acceptanceScene: "preview", completionCondition: "approved", spendingLimit: { maxUsd: 2 } };
const edit = (dir, title) => upsertProposal(team, lane, { title, id: "p", promise }, owner, dir, dir);
const authorize = (dir, revision = 1) => authorizeProposalBuild(team, lane, { proposalId: "p", revision }, owner, dir, dir);
const work = { project: team, lane, kind: "deliver" };
function setup(homeDir = mkdtempSync(join(tmpdir(), "studio-hub-"))) {
  writeFileSync(join(homeDir, "teams.json"), JSON.stringify({ teams }));
  return { homeDir, rootDir: homeDir, baseDir: homeDir, appendLog() {} };
}

for (const callerRole of ["brainstorm", "lead"]) {
  for (const managed of [false, true]) {
    test(callerRole + (managed ? " with slots" : " before allocation") + " requires current owner authorization", async () => {
      const opts = setup();
      const input = { ...opts, callerRole, callerLane: lane, team, lane, role: "worker", profile: "Implement" };
      const gate = extra => checkStudioSpawnGate({ ...input, ...extra });
      await edit(opts.homeDir, "first");
      const job = managed ? await createWork({ ...work, promiseRef }, opts) : null;
      if (managed) await allocateSlots(opts);
      for (const profile of [...WRITER_ROLES, "Senior Reasoning - DSP", "Coder", "Art - Opus", "unknown", undefined]) {
        // idea-3135: a malformed promiseRef is a promise build that fails closed.
        for (const ref of ["p", "proposal:", "proposal:p/q", ["proposal:p"]]) {
          assert.equal(gate({ profile, kind: "idea", promiseRef: ref }).code, "PROMISE_NOT_AUTHORIZED", profile);
        }
        // A plain dispatch (no promiseRef) is not a promise build: it spawns freely.
        for (const ref of [undefined, ""]) {
          assert.equal(gate({ profile, kind: "idea", promiseRef: ref }).allowed, true, profile);
        }
      }
      if (!managed) assert.equal(gate({ profile: "Research", targetRole: "implement" }).allowed, true);
      assert.equal(gate({ promiseRef }).code, "PROMISE_NOT_AUTHORIZED");
      assert.equal(gate({ promiseRef: "proposal:absent" }).code, "PROMISE_NOT_AUTHORIZED");
      await authorize(opts.homeDir);
      if (managed) {
        assert.equal(gate({ promiseRef }).code, "NO_STUDIO_SLOT");
        await allocateSlots(opts);
        assert.equal(gate({ workId: job.workId }).workId, job.workId);
        assert.equal(gate({ promiseRef }).workId, job.workId);
      }
      assert.equal(gate({ promiseRef }).allowed, true);
      assert.equal(gate({ promiseRef, workId: "other" }).code, "NO_STUDIO_SLOT");
      await edit(opts.homeDir, "changed");
      assert.equal(gate({ promiseRef }).code, "PROMISE_STALE");
      await authorize(opts.homeDir, 2);
      if (managed) assert.equal(gate({ promiseRef }).code, "PROMISE_STALE");
      else assert.equal(gate({ promiseRef }).allowed, true);
    });
  }

  test(callerRole + " preserves non-writers and feature callers, including unlinked active work", async () => {
    const opts = setup();
    const input = { ...opts, callerRole, callerLane: lane, team, lane, role: "worker" };
    for (const managed of [false, true]) {
      if (managed) {
        await createWork(work, opts);
        await allocateSlots(opts);
      }
      for (const profile of ["Research", "Pre-check", "Review", "UX Review", "Planner", "Spec - Opus", "Reviewer"]) {
        assert.equal(checkStudioSpawnGate({ ...input, profile }).allowed, true, profile);
      }
      for (const role of ["brainstorm", "buddy", "lead"]) {
        assert.equal(checkStudioSpawnGate({ ...input, role }).allowed, true);
      }
      // idea-3135: hub seat and feature lead plain dispatches (no promiseRef) both spawn freely.
      assert.equal(checkStudioSpawnGate({ ...input, profile: "Implement" }).allowed, true);
      assert.equal(checkStudioSpawnGate({ ...input, profile: "Implement", callerLane: team }).allowed, true);
      assert.doesNotThrow(() => roleSpawnProfile("Implement", { ...input, callerIsHub: true, kind: "idea" }));
    }
  });
}

test("an unmanaged grant still respects project, capacity and spend limits", async () => {
  const opts = setup();
  const gate = (extra = {}) => checkStudioSpawnGate({ ...opts, team, lane, callerIsHub: true, callerRole: "lead",
    role: "worker", targetRole: "Implement", promiseRef, authorizePromiseFn: () => ({
      authorized: true, revision: 1, kind: "explore", ...extra,
    }) });
  assert.equal(gate({ spendingLimit: { maxUnits: 0 } }).code, "SPEND_CAP");
  await setStudioCaps({ exploreSlots: 0 }, opts);
  assert.equal(gate().code, "NO_STUDIO_SLOT");
  await setProjectPosture({ project: team, posture: "park" }, opts);
  assert.equal(gate().code, "PROJECT_PAUSED");
});

// Real MCP -> RunnerBackend -> before.agent.create. Only the runner transport is fake.
test("both MCP names and the final hook use verified seats and the registered lane checkout", async t => {
  const homeDir = process.env.VIBESQUAD_HOME;
  const rootDir = mkdtempSync(join(tmpdir(), "studio-runtime-"));
  const dir = mkdtempSync(join(tmpdir(), "studio-checkout-"));
  const opts = { homeDir, rootDir, appendLog() {} };
  process.env.VIBESQUAD_ROOT = rootDir;
  process.env.VIBESQUAD_TEAMS_FILE = join(homeDir, "teams.json");
  writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({
    teams: [{ id: team, lanes: [{ id: lane, hub: true, path: dir }, { id: team }] }],
  }));
  process.env.VIBESQUAD_PROFILES_PATH = join(homeDir, "profiles.json");
  writeFileSync(process.env.VIBESQUAD_PROFILES_PATH, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }));
  const { createPlugin } = await import("../server/hooks/agent-duties.ts");
  const handlers = new Map(), posts = [];
  let now = 0;
  const stop = createPlugin({ startWatcher: false, log() {}, cappedProviders: {}, usageProviders: [],
    dispatchSlots: createDispatchSlots({ clock: () => now, ttlMs: 1 }),
  })({ before: (name, fn) => (handlers.set(name, fn), () => {}), on: () => () => {} });
  t.after(() => stop());
  const caller = { id: "rn-hub", token: "test" };
  const record = { id: caller.id, team, lane, role: "brainstorm" };
  const backend = new RunnerBackend({
    client: {
      requireRunning: async () => { now += 10; },
      verifyAgent: async () => record,
      request: async (_method, route, body) => {
        assert.equal(route, "/agents");
        posts.push(body);
        return { id: "rn-" + posts.length };
      },
    },
    hooks: { before: (name, payload) => handlers.get(name)(payload) },
  });
  backend.fetchAgent = async id => ({ agent: { id, ...posts.at(-1), labels: posts.at(-1).meta.labels } });
  backend.refreshLaneWhosHere = async () => {};
  const createAgent = req => backend.createAgent({ ...req, caller });
  const forged = { callerRole: "worker", callerLane: team, callerIsHub: false, profile: "Review",
    targetRole: "Planner", kind: "idea", lane: team, role: "utility" };
  await edit(dir, "first");
  for (const [name, role] of [["spawn_worker", "brainstorm"], ["create_agent", "lead"]]) {
    record.role = role;
    record.overlord = role === "lead";
    const ctx = createContext({
      env: { ...process.env, VS_AGENT_ID: caller.id, VS_AGENT_TOKEN: caller.token, VS_LANE: team, VS_ROLE: "worker" },
      cwd: dir, exp14: false, loadProfiles: async () => DEFAULT_PACK_PROFILES,
      withBackend: async (_, fn) => fn({ createAgent, verifyAgent: async () => record, fetchAgents: async () => [] }),
      writeLog: async () => {},
    });
    const spawn = extra => callTool(ctx, name, { title: "test", prompt: "go", profile: "Implement", ...extra });
    // idea-3135: plain hub dispatches (no promiseRef) spawn freely through MCP and the final hook.
    const postsBeforePlain = posts.length;
    for (const profile of ["Implement", "Work Order", "Art Painter", "Implement - Sonnet"]) {
      await spawn({ profile, labels: forged });
      assert.equal(posts.at(-1).meta.labels["vs.promise-ref"], undefined, profile);
    }
    await spawn({ profile: null, provider: "codex", model: "gpt-6.2-sol" });
    await createAgent({ config: { provider: "codex", cwd: dir }, labels: { team, lane: team, profile: "Implement", role: "worker" } });
    assert.equal(posts.length, postsBeforePlain + 7); // Art Painter also seats its Art Director
    // idea-3135 M1: promiseRef "" (arg or explicit label) is a plain dispatch on both MCP names and is
    // never stamped; whitespace-only and non-string refs fail closed before any post.
    const noRef = () => !JSON.stringify(posts.at(-1)).includes("vs.promise-ref") &&
      !JSON.stringify(posts.at(-1)).includes("VS_PROMISE_REF");
    await spawn({ promiseRef: "" });
    assert.ok(noRef(), `${name}: "" stamped a promise ref`);
    await spawn({ profile: "Pre-check", promiseRef: "" });
    assert.ok(noRef(), `${name}: Pre-check "" stamped a promise ref`);
    await spawn({ labels: { "vs.promise-ref": "" } });
    assert.ok(noRef(), `${name}: empty label stamped a promise ref`);
    const postsBeforeBad = posts.length;
    for (const bad of ["   ", false, 0, {}, ["proposal:p"]]) {
      for (const profile of ["Implement", "Pre-check"]) {
        await assert.rejects(spawn({ profile, promiseRef: bad }), { code: "PROMISE_NOT_AUTHORIZED" },
          `${name} ${profile} promiseRef=${JSON.stringify(bad)}`);
        await assert.rejects(spawn({ profile, labels: { "vs.promise-ref": bad } }), { code: "PROMISE_NOT_AUTHORIZED" },
          `${name} ${profile} label=${JSON.stringify(bad)}`);
      }
    }
    assert.equal(posts.length, postsBeforeBad);
    const postsBeforePromise = posts.length;
    const labels = { "vs.promise-ref": promiseRef };
    if (role === "brainstorm") {
      for (const invalid of ["p", "proposal:p/q", [promiseRef]]) {
        await assert.rejects(spawn({ promiseRef: invalid }), { code: "PROMISE_NOT_AUTHORIZED", status: 409 });
      }
      await assert.rejects(spawn({ labels }), { code: "PROMISE_NOT_AUTHORIZED" });
      await assert.rejects(spawn({ promiseRef }), { code: "PROMISE_NOT_AUTHORIZED", status: 409 });
      assert.equal(posts.length, postsBeforePromise);
      await authorize(dir);
      await assert.rejects(spawn({ promiseRef: "proposal:missing" }), { code: "PROMISE_NOT_AUTHORIZED" });
      await assert.rejects(spawn({ promiseRef, kind: "explore" }), { code: "PROMISE_NOT_AUTHORIZED" });
      await spawn({ promiseRef, kind: "deliver" });
      assert.equal(posts.at(-1).meta.labels.kind, "deliver");
    } else {
      await createWork({ ...work, promiseRef }, opts);
      await allocateSlots(opts);
      await spawn({ labels, promiseRef: "proposal:missing" });
    }
    assert.equal(posts.at(-1).meta.labels["vs.promise-ref"], promiseRef);
    if (role === "lead") assert.ok(posts.at(-1).meta.labels["vs.work-id"]);
    await spawn({ profile: "Pre-check" });
    if (role === "lead") {
      await edit(dir, "revision after allocation");
      await assert.rejects(spawn({ promiseRef }), { code: "PROMISE_STALE", status: 409 });
      await assert.rejects(createAgent({
        config: { provider: "codex", cwd: dir },
        labels: { ...labels, team, lane, profile: "Implement", role: "worker" },
      }), { code: "PROMISE_STALE", status: 409 });
    }
  }
  assert.equal(posts.length, 4 + 2 * 10);
  // idea-3135 M2: the final hook reads vs.promise-ref by presence, not truthiness: false, 0 and
  // whitespace-only refs are supplied invalid refs and refuse fail-closed before the runner post.
  for (const role of ["brainstorm", "lead"]) {
    record.role = role;
    record.overlord = role === "lead";
    const postsBeforeHook = posts.length;
    for (const bad of [false, 0, "   "]) {
      await assert.rejects(createAgent({
        config: { provider: "codex", cwd: dir },
        labels: { "vs.promise-ref": bad, team, lane, profile: "Implement", role: "worker" },
      }), { code: "PROMISE_NOT_AUTHORIZED", spawnRefused: true }, `hook ${role} ${JSON.stringify(bad)}`);
    }
    assert.equal(posts.length, postsBeforeHook);
  }
  for (const role of ["brainstorm", "lead"]) {
    record.role = role;
    record.overlord = role === "lead";
    for (const [targetRole, profile] of [["lead", "Lead"], ["brainstorm", "Buddy"]]) {
      const postsBeforeSpawn = posts.length;
      await createAgent({ config: { provider: "codex", cwd: dir },
        labels: { team, lane, role: targetRole, profile } });
      assert.equal(posts.length, postsBeforeSpawn + 1);
    }
  }
});

test("unmanaged feature lane allows authorized explore/deliver promiseRef and fails closed otherwise", async () => {
  const opts = setup();
  const featureLane = "desk";
  const otherLane = "other";
  writeFileSync(join(opts.homeDir, "teams.json"), JSON.stringify({
    teams: [{ id: team, lanes: [{ id: lane, hub: true }, { id: featureLane }, { id: otherLane }] }],
  }));
  await setProjectPosture({ project: team, posture: "maintain" }, opts);
  const initialState = readSchedulerState(opts);
  assert.deepEqual(initialState.work, {});
  assert.equal(initialState.slots, undefined);

  const explorePromise = { kind: "explore", curiosity: "palette", experiment: "compare swatches", spendingLimit: { maxUsd: 2 } };
  const deliverPromise = { ...promise, accountableLead: featureLane };
  await upsertProposal(team, featureLane, { title: "exp", id: "p-exp", promise: explorePromise }, owner, opts.rootDir, opts.baseDir);
  await upsertProposal(team, featureLane, { title: "del", id: "p-del", promise: deliverPromise }, owner, opts.rootDir, opts.baseDir);
  await upsertProposal(team, otherLane, { title: "other", id: "p-other", promise: { ...promise, accountableLead: otherLane } }, owner, opts.rootDir, opts.baseDir);
  await authorizeProposalBuild(team, otherLane, { proposalId: "p-other", revision: 1 }, owner, opts.rootDir, opts.baseDir);

  const gate = extra => checkStudioSpawnGate({
    ...opts, callerRole: "lead", callerLane: featureLane, team, lane: featureLane,
    role: "worker", profile: "Implement", ...extra,
  });

  // Unauthorized, missing, wrong-lane, and malformed promiseRefs fail closed.
  assert.equal(gate({ promiseRef: "proposal:p-exp" }).code, "PROMISE_NOT_AUTHORIZED");
  assert.equal(gate({ promiseRef: "proposal:p-del" }).code, "PROMISE_NOT_AUTHORIZED");
  assert.equal(gate({ promiseRef: "proposal:missing" }).code, "PROMISE_NOT_AUTHORIZED");
  assert.equal(gate({ promiseRef: "proposal:p-other" }).code, "PROMISE_NOT_AUTHORIZED");
  for (const bad of ["p-del", "proposal:", "proposal:p/q", ["proposal:p-del"]]) {
    assert.equal(gate({ promiseRef: bad }).code, "PROMISE_NOT_AUTHORIZED");
  }

  // Authorized explore and deliver promises are allowed on the unmanaged feature lane.
  await authorizeProposalBuild(team, featureLane, { proposalId: "p-exp", revision: 1 }, owner, opts.rootDir, opts.baseDir);
  await authorizeProposalBuild(team, featureLane, { proposalId: "p-del", revision: 1 }, owner, opts.rootDir, opts.baseDir);
  assert.equal(gate({ promiseRef: "proposal:p-exp" }).allowed, true);
  assert.equal(gate({ promiseRef: "proposal:p-exp", kind: "explore" }).allowed, true);
  assert.equal(gate({ promiseRef: "proposal:p-del" }).allowed, true);
  assert.equal(gate({ promiseRef: "proposal:p-del", kind: "deliver" }).allowed, true);
  assert.equal(gate({ promiseRef: "proposal:p-exp", kind: "deliver" }).code, "PROMISE_NOT_AUTHORIZED");

  // Editing the proposal makes the prior authorization stale until re-authorized.
  await upsertProposal(team, featureLane, { title: "del v2", id: "p-del", promise: deliverPromise }, owner, opts.rootDir, opts.baseDir);
  assert.equal(gate({ promiseRef: "proposal:p-del" }).code, "PROMISE_STALE");
  await authorizeProposalBuild(team, featureLane, { proposalId: "p-del", revision: 2 }, owner, opts.rootDir, opts.baseDir);
  assert.equal(gate({ promiseRef: "proposal:p-del" }).allowed, true);
});

test("read-only spawns with promiseRef on an unmanaged lane authorize cleanly without write-autonomy false refusals", async () => {
  const featureLane = "desk";
  for (const autonomy of [null, "health"]) {
    const opts = setup();
    writeFileSync(join(opts.homeDir, "teams.json"), JSON.stringify({
      teams: [{ id: team, ...(autonomy ? { direction: { autonomy } } : {}), lanes: [{ id: lane, hub: true }, { id: featureLane }] }],
    }));
    const explorePromise = { kind: "explore", curiosity: "palette", experiment: "compare swatches", spendingLimit: { maxUsd: 2 } };
    await upsertProposal(team, featureLane, { title: "exp", id: "p-exp", promise: explorePromise }, owner, opts.rootDir, opts.baseDir);
    await authorizeProposalBuild(team, featureLane, { proposalId: "p-exp", revision: 1 }, owner, opts.rootDir, opts.baseDir);

    const gate = extra => checkStudioSpawnGate({
      ...opts, callerRole: "lead", callerLane: featureLane, team, lane: featureLane,
      role: "worker", ...extra,
    });

    for (const profile of ["Review", "Pre-check"]) {
      assert.equal(gate({ profile, promiseRef: "proposal:p-exp" }).allowed, true, `${autonomy}/${profile}`);
      assert.equal(gate({ profile, promiseRef: "proposal:missing" }).code, "PROMISE_NOT_AUTHORIZED", `${autonomy}/${profile}`);
      assert.equal(gate({ profile, promiseRef: "bad-ref" }).code, "PROMISE_NOT_AUTHORIZED", `${autonomy}/${profile}`);
    }
    if (autonomy === "health") {
      assert.equal(gate({ profile: "Implement", promiseRef: "proposal:p-exp" }).code, "AUTONOMY_HEALTH_ONLY");
    }
    await upsertProposal(team, featureLane, { title: "exp v2", id: "p-exp", promise: explorePromise }, owner, opts.rootDir, opts.baseDir);
    assert.equal(gate({ profile: "Review", promiseRef: "proposal:p-exp" }).code, "PROMISE_STALE");
  }
});

test("unmanaged feature-lane promiseRef still enforces capacity, spend, blocked work, and managed slots", async t => {
  const opts = setup();
  const featureLane = "desk";
  writeFileSync(join(opts.homeDir, "teams.json"), JSON.stringify({
    teams: [{ id: team, lanes: [{ id: lane, hub: true }, { id: featureLane }] }],
  }));
  const gate = extra => checkStudioSpawnGate({
    ...opts, callerRole: "lead", callerLane: featureLane, team, lane: featureLane,
    role: "worker", profile: "Implement", ...extra,
  });

  // Spend limit enforced on unmanaged feature-lane promiseRef.
  assert.equal(gate({
    promiseRef: "proposal:exp",
    authorizePromiseFn: () => ({ authorized: true, revision: 1, kind: "explore", spendingLimit: { maxUnits: 0 } }),
  }).code, "SPEND_CAP");

  // Capacity limit (exploreSlots: 0) enforced while still unmanaged (state.slots === undefined).
  const prevExploreSlots = process.env.VS_STUDIO_EXPLORE_SLOTS;
  t.after(() => {
    if (prevExploreSlots === undefined) delete process.env.VS_STUDIO_EXPLORE_SLOTS;
    else process.env.VS_STUDIO_EXPLORE_SLOTS = prevExploreSlots;
  });
  process.env.VS_STUDIO_EXPLORE_SLOTS = "0";
  assert.equal(readSchedulerState(opts).slots, undefined);
  assert.equal(gate({
    promiseRef: "proposal:exp",
    authorizePromiseFn: () => ({ authorized: true, revision: 1, kind: "explore" }),
  }).code, "NO_STUDIO_SLOT");
  delete process.env.VS_STUDIO_EXPLORE_SLOTS;

  // Queued and held (blocked) work still refuses with NO_STUDIO_SLOT before allocation.
  const deliverPromise = { ...promise, accountableLead: featureLane };
  await upsertProposal(team, featureLane, { title: "del", id: "p-del", promise: deliverPromise }, owner, opts.rootDir, opts.baseDir);
  await authorizeProposalBuild(team, featureLane, { proposalId: "p-del", revision: 1 }, owner, opts.rootDir, opts.baseDir);
  const queued = await createWork({ project: team, lane: featureLane, kind: "deliver", promiseRef: "proposal:p-del" }, opts);
  assert.equal(readSchedulerState(opts).slots, undefined);
  assert.equal(gate({ promiseRef: "proposal:p-del" }).code, "NO_STUDIO_SLOT");
  await holdHere({ workId: queued.workId }, opts);
  assert.equal(gate({ promiseRef: "proposal:p-del" }).code, "NO_STUDIO_SLOT");

  // Managed studio (state.slots set after allocateSlots) still refuses unallocated promiseRef with NO_STUDIO_SLOT.
  await allocateSlots(opts);
  assert.ok(Array.isArray(readSchedulerState(opts).slots));
  assert.equal(gate({
    promiseRef: "proposal:exp",
    authorizePromiseFn: () => ({ authorized: true, revision: 1, kind: "explore" }),
  }).code, "NO_STUDIO_SLOT");
  assert.equal(gate({
    profile: "Review",
    promiseRef: "proposal:exp",
    authorizePromiseFn: () => ({ authorized: true, revision: 1, kind: "explore" }),
  }).code, "NO_STUDIO_SLOT");
});

// idea-3135 (owner 12-21): the promise gate applies only to promise builds.
test("idea-3135: hub Overlord and lane lead plain Implement dispatches spawn freely; promise builds stay gated", async () => {
  const opts = setup();
  const featureLane = "desk";
  writeFileSync(join(opts.homeDir, "teams.json"), JSON.stringify({
    teams: [{ id: team, lanes: [{ id: lane, hub: true }, { id: featureLane }] }],
  }));
  const seats = {
    hubOverlord: { callerRole: "lead", callerLane: lane, callerIsHub: true },
    hubBuddy: { callerRole: "brainstorm", callerLane: lane },
    laneLead: { callerRole: "lead", callerLane: featureLane },
  };
  for (const [name, seat] of Object.entries(seats)) {
    for (const target of [lane, featureLane]) {
      const input = { ...opts, ...seat, team, lane: target, role: "worker", profile: "Implement" };
      // Plain dispatch: no promiseRef, no workId.
      const plain = checkStudioSpawnGate(input);
      assert.equal(plain.allowed, true, `${name} -> ${target}: ${plain.code}`);
      assert.equal(plain.workId, undefined);
      assert.doesNotThrow(() => roleSpawnProfile("Implement", input), `${name} -> ${target}`);
      // Promise build with a malformed, missing or unauthorized ref fails closed.
      for (const bad of ["p", "proposal:", ["proposal:p"], "proposal:missing", promiseRef]) {
        const gate = checkStudioSpawnGate({ ...input, promiseRef: bad });
        assert.equal(gate.code, "PROMISE_NOT_AUTHORIZED", `${name} -> ${target}: ${JSON.stringify(bad)}`);
        assert.throws(() => roleSpawnProfile("Implement", { ...input, promiseRef: bad }),
          { code: "PROMISE_NOT_AUTHORIZED", spawnRefused: true });
      }
    }
  }
  // Authorized promise on the hub lane: allowed, then tracked to its allocated work once managed.
  await edit(opts.homeDir, "first");
  await authorize(opts.homeDir);
  const hub = { ...opts, ...seats.hubOverlord, team, lane, role: "worker", profile: "Implement" };
  assert.equal(checkStudioSpawnGate({ ...hub, promiseRef }).allowed, true);
  const job = await createWork({ ...work, promiseRef }, opts);
  await allocateSlots(opts);
  assert.equal(checkStudioSpawnGate({ ...hub, promiseRef }).workId, job.workId);
  // H1: a plain dispatch (no promiseRef, no workId) never inherits the lane's active promise work.
  const plainSeats = Object.values(seats).map(seat => ({ ...opts, ...seat, team, lane, role: "worker", profile: "Implement" }));
  const plainOk = label => {
    for (const input of plainSeats) {
      for (const ref of [undefined, null, ""]) {
        const plain = checkStudioSpawnGate({ ...input, promiseRef: ref });
        assert.equal(plain.allowed, true, `${label} ${input.callerRole}@${input.callerLane} ${JSON.stringify(ref)}: ${plain.code}`);
        assert.equal(plain.workId, undefined, `${label}: plain dispatch inherited ${plain.workId}`);
      }
    }
  };
  plainOk("active");
  // Blocked (held) promise work refuses the promise build fail-closed; a plain dispatch is not NO_STUDIO_SLOT.
  await holdHere({ workId: job.workId }, opts);
  assert.equal(checkStudioSpawnGate({ ...hub, promiseRef }).allowed, false);
  assert.equal(checkStudioSpawnGate({ ...hub, workId: job.workId }).allowed, false);
  plainOk("held");
  // Stale authorization still refuses the promise build; a plain dispatch is not PROMISE_STALE.
  await edit(opts.homeDir, "changed");
  assert.equal(checkStudioSpawnGate({ ...hub, promiseRef, workId: job.workId }).allowed, false);
  plainOk("held+stale");
});

test("idea-3135 H1: plain dispatch into a lane with active then stale promise work spawns without its workId", async () => {
  const opts = setup();
  await edit(opts.homeDir, "first");
  await authorize(opts.homeDir);
  const job = await createWork({ ...work, promiseRef }, opts);
  await allocateSlots(opts);
  const lead = { ...opts, callerRole: "lead", callerLane: lane, callerIsHub: true, team, lane, role: "worker", profile: "Implement" };
  assert.equal(checkStudioSpawnGate({ ...lead, promiseRef }).workId, job.workId);
  assert.equal(checkStudioSpawnGate(lead).allowed, true);
  assert.equal(checkStudioSpawnGate(lead).workId, undefined);
  await edit(opts.homeDir, "changed");
  assert.equal(checkStudioSpawnGate({ ...lead, promiseRef }).code, "PROMISE_STALE");
  assert.equal(checkStudioSpawnGate({ ...lead, workId: job.workId }).code, "PROMISE_STALE");
  const plain = checkStudioSpawnGate(lead);
  assert.equal(plain.allowed, true, plain.code);
  assert.equal(plain.workId, undefined);
  assert.doesNotThrow(() => roleSpawnProfile("Implement", lead));
  // AUTHORITY_REQUIRED still applies to plain dispatches.
  assert.equal(checkStudioSpawnGate({ ...lead, action: "release" }).code, "AUTHORITY_REQUIRED");
});

test("idea-3135 M2: allocator treats false, 0 and whitespace promiseRef as supplied and refuses fail-closed", () => {
  const opts = setup();
  for (const seat of [
    { callerRole: "lead", callerLane: lane, callerIsHub: true },
    { callerRole: "brainstorm", callerLane: lane },
    { callerRole: "lead", callerLane: team },
  ]) {
    for (const profile of ["Implement", "Pre-check", "Research"]) {
      const input = { ...opts, ...seat, team, lane, role: "worker", profile };
      for (const bad of [false, 0, "   ", {}, NaN]) {
        assert.equal(checkStudioSpawnGate({ ...input, promiseRef: bad }).code, "PROMISE_NOT_AUTHORIZED",
          `${seat.callerRole} ${profile} ${String(bad)}`);
      }
      for (const absent of [undefined, null, ""]) {
        assert.equal(checkStudioSpawnGate({ ...input, promiseRef: absent }).allowed, true, `${profile} ${String(absent)}`);
      }
    }
  }
});

test("idea-3135 r2 H1: plain dispatch into a lane whose non-promise work hit SPEND_CAP (now held) still refuses SPEND_CAP", async () => {
  const opts = setup();
  const lead = { ...opts, callerRole: "lead", callerLane: lane, callerIsHub: true, team, lane, role: "worker", profile: "Implement" };
  const job = await createWork({ ...work, spendingLimit: { maxUsd: 1 } }, opts);
  await allocateSlots(opts);
  assert.equal(readSchedulerState(opts).work[job.workId].state, "active");
  // Active non-promise work: a plain dispatch attaches it for spend tracking.
  assert.equal(checkStudioSpawnGate(lead).workId, job.workId);
  const spent = await recordWorkSpend(job.workId, { usd: 1 }, opts);
  assert.equal(spent.state, "held");
  assert.equal(spent.stopReason, "spend-cap");
  assert.equal(checkStudioSpawnGate(lead).code, "SPEND_CAP");
  assert.throws(() => roleSpawnProfile("Implement", lead), { code: "SPEND_CAP", spawnRefused: true });
  // Still never inherits promise work, and a non-spend-cap hold of non-promise work does not refuse.
  const other = await createWork({ project: team, lane: team, kind: "deliver" }, opts);
  await allocateSlots(opts);
  await holdHere({ workId: other.workId }, opts);
  const plain = checkStudioSpawnGate({ ...lead, lane: team });
  assert.equal(plain.allowed, true, plain.code);
  assert.equal(plain.workId, undefined);
});

test("idea-3135 r2 M2: roleSpawnProfile treats false, 0 and NaN promiseRef as supplied with no other studio context", () => {
  for (const bad of [false, 0, NaN]) {
    assert.throws(() => roleSpawnProfile("Implement", { promiseRef: bad }),
      { code: "PROMISE_NOT_AUTHORIZED", spawnRefused: true }, String(bad));
  }
  assert.notEqual(roleSpawnProfile("Implement", { promiseRef: undefined }), null);
});

test("idea-3135 r2 M3: published promiseRef schema accepts null like both handlers", async () => {
  const { VS_TOOLS } = await import("../server/mcp/tools.mjs");
  const schema = VS_TOOLS.spawn_worker.inputSchema.properties.promiseRef;
  assert.deepEqual(schema.type, ["string", "null"]);
  const re = new RegExp(schema.pattern);
  for (const ok of ["", "proposal:p", "proposal:a.b-c"]) assert.ok(re.test(ok), ok);
  for (const bad of ["   ", "p", "proposal:", "proposal:p/q"]) assert.ok(!re.test(bad), bad);
});

// Real MCP -> RunnerBackend -> before.agent.create, with the lane's work changed between preflight and the final hook.
test("idea-3135 r2 M1: MCP-inferred workId that leaves active before the final hook keeps plain-dispatch semantics", async t => {
  const homeDir = process.env.VIBESQUAD_HOME;
  const T = "m1studio", L = "m1hub";
  const rootDir = mkdtempSync(join(tmpdir(), "studio-runtime-"));
  const dir = mkdtempSync(join(tmpdir(), "studio-checkout-"));
  const opts = { homeDir, rootDir, appendLog() {} };
  process.env.VIBESQUAD_ROOT = rootDir;
  process.env.VIBESQUAD_TEAMS_FILE = join(homeDir, "teams.json");
  writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({
    teams: [{ id: T, lanes: [{ id: L, hub: true, path: dir }, { id: T }] }],
  }));
  process.env.VIBESQUAD_PROFILES_PATH = join(homeDir, "profiles.json");
  writeFileSync(process.env.VIBESQUAD_PROFILES_PATH, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }));
  const { createPlugin } = await import("../server/hooks/agent-duties.ts");
  const handlers = new Map(), posts = [];
  let now = 0;
  const stop = createPlugin({ startWatcher: false, log() {}, cappedProviders: {}, usageProviders: [],
    dispatchSlots: createDispatchSlots({ clock: () => now, ttlMs: 1 }),
  })({ before: (name, fn) => (handlers.set(name, fn), () => {}), on: () => () => {} });
  t.after(() => stop());
  const caller = { id: "rn-m1", token: "test" };
  const record = { id: caller.id, team: T, lane: L, role: "lead", overlord: true };
  let race = null; // runs once, after the MCP preflight and before the final hook
  const backend = new RunnerBackend({
    client: {
      requireRunning: async () => { now += 10; },
      verifyAgent: async () => record,
      request: async (_method, _route, body) => (posts.push(body), { id: "rn-" + posts.length }),
    },
    hooks: { before: async (name, payload) => {
      if (name === "agent.create" && race) { const r = race; race = null; await r(); }
      return handlers.get(name)(payload);
    } },
  });
  backend.fetchAgent = async id => ({ agent: { id, ...posts.at(-1), labels: posts.at(-1).meta.labels } });
  backend.refreshLaneWhosHere = async () => {};
  const createAgent = req => backend.createAgent({ ...req, caller });
  const ctx = createContext({
    env: { ...process.env, VS_AGENT_ID: caller.id, VS_AGENT_TOKEN: caller.token, VS_LANE: L, VS_ROLE: "worker" },
    cwd: dir, exp14: false, loadProfiles: async () => DEFAULT_PACK_PROFILES,
    withBackend: async (_, fn) => fn({ createAgent, verifyAgent: async () => record, fetchAgents: async () => [] }),
    writeLog: async () => {},
  });
  const spawn = extra => callTool(ctx, "spawn_worker", { title: "test", prompt: "go", profile: "Implement", ...extra });
  const workOf = () => posts.at(-1).meta.labels["vs.work-id"];
  const job = await createWork({ project: T, lane: L, kind: "deliver", spendingLimit: { maxUsd: 1 } }, opts);
  await allocateSlots(opts);
  assert.equal(readSchedulerState(opts).work[job.workId].state, "active");
  // No race: the plain dispatch is tracked to the lane's active non-promise work.
  await spawn({});
  assert.equal(workOf(), job.workId);
  assert.equal(posts.at(-1).meta.labels["vs.work-id-inferred"], "1");
  // A caller cannot forge the inferred marker onto an explicit workId.
  await spawn({ labels: { "vs.work-id": job.workId, "vs.work-id-inferred": "1" } });
  assert.equal(posts.at(-1).meta.labels["vs.work-id-inferred"], undefined);
  // Race: the inferred work is held (not a spend cap) after preflight. The final hook re-runs the plain
  // dispatch check: no NO_STUDIO_SLOT, and the stale workId is dropped.
  const before = posts.length;
  race = () => holdHere({ workId: job.workId }, opts);
  await spawn({});
  assert.equal(posts.length, before + 1);
  assert.equal(workOf(), undefined);
  assert.equal(posts.at(-1).meta.labels["vs.work-id-inferred"], undefined);
  assert.ok(!JSON.stringify(posts.at(-1)).includes("VS_WORK_ID"), "stale VS_WORK_ID env kept");
  // A caller-supplied workId to held work stays slot-gated.
  await assert.rejects(spawn({ labels: { "vs.work-id": job.workId } }), { code: "NO_STUDIO_SLOT" });
  // Race into a spend cap: the plain dispatch still refuses SPEND_CAP at the final hook.
  const job2 = await createWork({ project: T, lane: L, kind: "deliver", spendingLimit: { maxUsd: 1 } }, opts);
  await allocateSlots(opts);
  const before2 = posts.length;
  race = () => recordWorkSpend(job2.workId, { usd: 1 }, opts);
  await assert.rejects(spawn({}), { code: "SPEND_CAP" });
  assert.equal(posts.length, before2);
});
