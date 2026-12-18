import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWork, setProjectPosture } from "../server/studio-scheduler.mjs";
import { allocateSlots, checkStudioSpawnGate, setStudioCaps } from "../server/studio-allocator.mjs";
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
        for (const ref of [undefined, "", "p", "proposal:", "proposal:p/q", ["proposal:p"]]) {
          assert.equal(gate({ profile, kind: "idea", promiseRef: ref }).code, "INERT_THINKING_SPACE", profile);
        }
      }
      assert.equal(gate({ profile: "Research", targetRole: "implement" }).code, "INERT_THINKING_SPACE");
      assert.equal(gate({ promiseRef }).code, "PROMISE_NOT_AUTHORIZED");
      assert.equal(gate({ promiseRef: "proposal:absent" }).code, "PROMISE_NOT_AUTHORIZED");
      await authorize(opts.homeDir);
      if (managed) {
        assert.equal(gate({ promiseRef }).code, "NO_STUDIO_SLOT");
        await allocateSlots(opts);
        assert.equal(gate({ workId: job.workId }).code, "INERT_THINKING_SPACE");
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
      assert.equal(checkStudioSpawnGate({ ...input, profile: "Implement" }).code, "INERT_THINKING_SPACE");
      assert.equal(checkStudioSpawnGate({ ...input, profile: "Implement", callerLane: team }).allowed, true);
      assert.throws(() => roleSpawnProfile("Implement", { ...input, callerIsHub: true, kind: "idea" }),
        { code: "INERT_THINKING_SPACE", spawnRefused: true });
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
    for (const profile of ["Implement", "Work Order", "Art Painter", "Implement - Sonnet"]) {
      await assert.rejects(spawn({ profile, labels: forged }), { code: "INERT_THINKING_SPACE" });
    }
    await assert.rejects(spawn({ profile: null, provider: "codex", model: "gpt-6.2-sol" }), { code: "INERT_THINKING_SPACE" });
    const postsBeforeDirectSpawns = posts.length;
    for (const roleHint of ["worker", "lead", "brainstorm", undefined]) {
      await assert.rejects(createAgent({
        config: { provider: "codex", cwd: dir, ...(roleHint ? {} : { title: "★ fake" }) },
        labels: { team, lane: team, profile: "Implement", ...(roleHint ? { role: roleHint } : {}) },
      }), { code: "INERT_THINKING_SPACE", spawnRefused: true }, `caller=${role}, target=${roleHint ?? "Lead title"}`);
    }
    assert.equal(posts.length, postsBeforeDirectSpawns);
    const labels = { "vs.promise-ref": promiseRef };
    if (role === "brainstorm") {
      for (const invalid of ["p", "proposal:p/q", [promiseRef]]) {
        await assert.rejects(spawn({ promiseRef: invalid }), { code: "INERT_THINKING_SPACE", status: 409 });
      }
      await assert.rejects(spawn({ profile: "Pre-check", promiseRef: "" }), /Invalid promiseRef/);
      await assert.rejects(spawn({ labels }), { code: "PROMISE_NOT_AUTHORIZED" });
      await assert.rejects(spawn({ promiseRef }), { code: "PROMISE_NOT_AUTHORIZED", status: 409 });
      assert.equal(posts.length, 0);
      await authorize(dir);
      await assert.rejects(spawn({ promiseRef: "proposal:missing" }), { code: "PROMISE_NOT_AUTHORIZED" });
      await assert.rejects(spawn({ promiseRef, kind: "explore" }), { code: "PROMISE_NOT_AUTHORIZED" });
      await assert.rejects(spawn({ promiseRef, labels: { "vs.promise-ref": "" } }), { code: "INERT_THINKING_SPACE" });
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
  assert.equal(posts.length, 4);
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
