import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OWNER_STOPPED_LABEL, protectedMetaIn } from "../runner/runner.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { appendVsLogEntry } from "../server/brainstorm.mjs";
import { buildContextChips } from "../server/context-chips.mjs";
import { CAPPED_HANDOFF_LABEL, createLeadHandoffCoordinator, pilotLaneChipsFor, pilotWork } from "../server/lead-handoff.mjs";
import { createOneChatContinuity, findUnattendedActiveWork, isOwnerStopped, selectLiveLead, startOneChatContinuity } from "../server/one-chat-continuity.mjs";
import { readReplyReceipt, withReplyLane } from "../server/owner-replies.mjs";
import {
  allocateSlots,
  checkpointWork,
  createWork,
  getWork,
  holdHere,
  recordWorkSpend,
  retireWork,
  setStudioCaps,
  unhold,
} from "../server/studio-scheduler.mjs";
import { patchTeamsRegistryAsync } from "../server/teams-file.mjs";

const scope = { project: "site", lane: "art" };

function mkLead(id, { status = "idle", resumable, lane = "art", team = "site", provider = "claude", model = "claude-opus-4-6", extraLabels = {}, ...rest } = {}) {
  return {
    id,
    title: `★ Art1`,
    status,
    ...(resumable !== undefined ? { resumable } : {}),
    provider,
    model,
    cwd: "/tmp/site",
    labels: { team, lane, lead: lane, role: "lead", ord: "1", ...extraLabels },
    ...rest,
  };
}

function mkWorker(id, { status = "running", workId, parentId = "lead-1", lane = "art", team = "site", extraLabels = {} } = {}) {
  return {
    id,
    title: `Worker ${id}`,
    status,
    cwd: "/tmp/site",
    labels: {
      team,
      lane,
      role: "worker",
      "vs.parent": parentId,
      ...(workId ? { "vs.work-id": workId } : {}),
      ...extraLabels,
    },
  };
}

function setup(t, { lanes = [{ id: "art", controller: "one-chat" }, { id: "web", controller: "classic" }], folders = [] } = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), "one-chat-continuity-"));
  const oldHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = homeDir;
  t.after(() => { process.env.VIBESQUAD_HOME = oldHome; });

  const teamsFile = join(homeDir, "teams.json");
  const writeTeams = (nextTeams, nextFolders = folders) => {
    writeFileSync(teamsFile, JSON.stringify({ folders: nextFolders, teams: nextTeams }), "utf8");
  };
  writeTeams([{ id: "site", name: "Site", paths: ["/tmp/site"], lanes }]);

  const opts = { homeDir, rootDir: homeDir, appendLog() {} };
  const sent = [];
  const logs = [];
  let agents = [mkLead("lead-1")];

  const makeLoop = (overrides = {}) =>
    createOneChatContinuity({
      rootDir: homeDir,
      baseHome: homeDir,
      listAgents: async () => agents,
      freshAgent: async (id) => agents.find((a) => a.id === id) ?? null,
      openNeedsYou: async () => false,
      send: async (id, text, sendOpts) => {
        sent.push({ id, text, opts: sendOpts });
        return { delivered: true };
      },
      log: async (entry) => {
        logs.push(entry);
      },
      ...overrides,
    });

  return {
    homeDir,
    opts,
    sent,
    logs,
    writeTeams,
    getAgents: () => agents,
    setAgents: (next) => { agents = next; },
    makeLoop,
  };
}

test("2 parallel jobs (deliver + explore) + follow-on queued job advances without owner and coalesces wakes", async (t) => {
  const { opts, sent, setAgents, makeLoop } = setup(t);

  // Create 2 parallel active jobs (deliver + explore) and 1 queued follow-on deliver job depending on job A.
  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "implement A" }, opts);
  const jobB = await createWork({ ...scope, kind: "explore", state: "active", nextAction: "explore B" }, opts);
  const jobC = await createWork(
    { ...scope, kind: "deliver", state: "queued", dependencies: [jobA.workId], nextAction: "follow-on C" },
    opts,
  );

  const lead = mkLead("lead-1");
  const wA = mkWorker("w-a", { status: "running", workId: jobA.workId });
  const wB = mkWorker("w-b", { status: "running", workId: jobB.workId });
  setAgents([lead, wA, wB]);

  const loop = makeLoop();

  // While both parallel workers are running: no wake, cap preserves C as queued.
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 0);
  assert.equal(getWork(jobC.workId, opts).state, "queued");

  // Job A finishes (merged) and worker w-a closes; worker w-b is still running in parallel.
  await retireWork(jobA.workId, { outcome: "merged", verificationSha: "abc1234" }, opts);
  setAgents([lead, wB]);

  // Without any owner input, continuity tick promotes C -> active and wakes One Chat lead once.
  const res1 = await loop.tick();
  assert.equal(res1.length, 1);
  assert.equal(res1[0].action, "continue");
  assert.deepEqual(res1[0].workIds, [jobC.workId]);
  assert.equal(getWork(jobC.workId, opts).state, "active");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, "lead-1");
  assert.match(sent[0].text, new RegExp(jobC.workId));
  assert.match(sent[0].text, /follow-on C/);
  assert.match(sent[0].text, /# Context chips \(art/);
  assert.match(sent[0].text, /- worker w-b/);

  // Repeated tick before C gets a worker does NOT spam a duplicate wake.
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 1);

  // Once worker w-c starts for C, unattended work is empty.
  const wC = mkWorker("w-c", { status: "running", workId: jobC.workId });
  setAgents([lead, wB, wC]);
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 1);

  // Both B and C finish -> no more active work -> 0 wakes.
  await retireWork(jobB.workId, { outcome: "merged" }, opts);
  await retireWork(jobC.workId, { outcome: "merged" }, opts);
  setAgents([lead]);
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 1);
});

test("handoff preserves queued independent/follow-on jobs in One Chat chips and wakes successor after step completes", async (t) => {
  const { homeDir, opts, sent, setAgents, makeLoop } = setup(t);

  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "active A" }, opts);
  const jobB = await createWork({ ...scope, kind: "explore", state: "active", nextAction: "active B" }, opts);
  const jobC = await createWork(
    { ...scope, kind: "deliver", state: "queued", dependencies: [jobA.workId], nextAction: "queued follow-on C" },
    opts,
  );

  const lead1 = mkLead("lead-1");
  const wA = mkWorker("w-a", { status: "running", workId: jobA.workId, parentId: "lead-1" });
  const wB = mkWorker("w-b", { status: "running", workId: jobB.workId, parentId: "lead-1" });

  // 1) pilotWork + pilotLaneChipsFor + buildContextChips preserve queued job C with state=queued and deps.
  const pw = pilotWork("site", "art", homeDir);
  assert.equal(pw.length, 3);
  const chips = pilotLaneChipsFor(lead1, [lead1, wA, wB], { rootDir: homeDir, baseHome: homeDir });
  assert.match(chips, new RegExp(jobA.workId));
  assert.match(chips, new RegExp(jobB.workId));
  assert.match(chips, new RegExp(`${jobC.workId}.*state=queued.*deps=${jobA.workId}`));

  // Deterministic ordering: active items appear before queued items even if workId sorts earlier.
  const ordered = buildContextChips({
    laneId: "art",
    work: [
      { workId: "wrk_001_queued", state: "queued", nextAction: "later" },
      { workId: "wrk_999_active", state: "active", nextAction: "now" },
    ],
  });
  assert.ok(ordered.indexOf("wrk_999_active") < ordered.indexOf("wrk_001_queued"));

  // 2) Real lead-handoff transfers queued work in successor prompt chips and does not stamp queued id into vs.work-id.
  let createdReq = null;
  const roster = [lead1, wA, wB];
  const coord = createLeadHandoffCoordinator({
    rootDir: homeDir,
    baseHome: homeDir,
    listAgents: async () => roster,
    getAgent: async (id) => roster.find((a) => a.id === id) ?? null,
    createAgent: async (req) => {
      createdReq = req;
      const succ = mkLead("lead-2", { extraLabels: { ord: "2", "vs.handoff-from": "lead-1" } });
      roster.push(succ);
      return succ;
    },
    setLabels: async (id, patch) => {
      const a = roster.find((x) => x.id === id);
      if (a) a.labels = { ...a.labels, ...patch };
    },
    sendMessage: async () => ({ ok: true }),
    reownWatches: async () => [],
  });

  await coord.triggerSelfHandoff(lead1, { reason: "context cap", forceSynthesize: true });
  assert.ok(createdReq, "successor must be created");
  assert.match(createdReq.prompt, new RegExp(`${jobC.workId}.*state=queued`), "successor chips must keep queued job C");
  assert.equal(createdReq.labels["vs.work-id"], undefined, "vs.work-id must not be set when multiple active/queued jobs exist");

  // 3) After handoff: lead-1 is retired, lead-2 is live. Job A finishes -> continuity wakes lead-2 (never lead-1).
  const retiredLead1 = { ...lead1, labels: { ...lead1.labels, role: "former-lead" } };
  const lead2 = mkLead("lead-2", { extraLabels: { ord: "2", "vs.handoff-from": "lead-1" } });
  const wBRepointed = mkWorker("w-b", { status: "running", workId: jobB.workId, parentId: "lead-2" });
  setAgents([retiredLead1, lead2, wBRepointed]);

  await retireWork(jobA.workId, { outcome: "merged" }, opts);
  const loop = makeLoop();
  const res = await loop.tick();
  assert.equal(res.length, 1);
  assert.equal(res[0].leadId, "lead-2");
  assert.deepEqual(res[0].workIds, [jobC.workId]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, "lead-2");
});

test("restart continuity resumes closed+resumable One Chat lead for follow-on work and pending owner reply", async (t) => {
  const { homeDir, opts, sent, setAgents, makeLoop } = setup(t);

  // Case A: Server restarts with a closed+resumable One Chat lead and queued follow-on work whose dependency finished.
  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "done before restart" }, opts);
  const jobC = await createWork(
    { ...scope, kind: "deliver", state: "queued", dependencies: [jobA.workId], nextAction: "resume after restart" },
    opts,
  );
  await retireWork(jobA.workId, { outcome: "merged" }, opts);

  const resumableLead = mkLead("lead-1", { status: "closed", resumable: true });
  setAgents([resumableLead]);

  // Brand-new continuity instance simulating post-restart server boot.
  const restartedLoop = makeLoop();
  const resA = await restartedLoop.tick();
  assert.equal(resA.length, 1);
  assert.equal(resA[0].action, "continue");
  assert.equal(resA[0].leadId, "lead-1");
  assert.deepEqual(resA[0].workIds, [jobC.workId]);
  assert.equal(getWork(jobC.workId, opts).state, "active");
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /resume after restart/);

  // Case B: Server restarts with a failed adoption block saved in owner-replies -> resumePilotLead recovers it once (no double wake).
  const adoptedLead = mkLead("lead-1", { status: "idle", extraLabels: { "vs.handoff-from": "lead-0" } });
  await withReplyLane({ teamId: "site", laneId: "art", baseHome: homeDir }, async (lane) => {
    await lane.deliver({
      kind: "adopt",
      agent: adoptedLead,
      chips: "# Context chips (art)\n- carry queued",
      text: "Adopted context.\n",
      send: async () => { throw new Error("interrupted before ack"); },
    }).catch(() => {});
  });

  setAgents([adoptedLead]);
  const restartedLoop2 = makeLoop();
  const resB = await restartedLoop2.tick();
  assert.equal(resB.length, 1);
  assert.equal(resB[0].action, "restart-reply");
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /Runtime restarted/);
  assert.match(sent[1].text, /carry queued/);
});

test("preserves holds, studio caps, spend caps, hard gates, and leaves classic lanes untouched", async (t) => {
  const { opts, sent, setAgents, makeLoop } = setup(t);

  // 1) Studio cap (maxDeliverPerProject = 1): while deliver A is active with worker w-a,
  //    independent queued deliver D MUST stay queued and MUST NOT wake the lead.
  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "deliver A" }, opts);
  const jobD = await createWork({ ...scope, kind: "deliver", state: "queued", nextAction: "deliver D" }, opts);
  const lead = mkLead("lead-1");
  const wA = mkWorker("w-a", { status: "running", workId: jobA.workId });
  setAgents([lead, wA]);

  const loop = makeLoop();
  assert.deepEqual(await loop.tick(), []);
  assert.equal(getWork(jobD.workId, opts).state, "queued", "maxDeliverPerProject=1 must keep D queued");
  assert.equal(sent.length, 0);

  // 2) Project hold blocks promotion and wakes even after job A finishes.
  await holdHere({ project: "site" }, opts);
  await retireWork(jobA.workId, { outcome: "merged" }, opts);
  setAgents([lead]);
  assert.deepEqual(await loop.tick(), []);
  assert.equal(getWork(jobD.workId, opts).state, "queued", "project hold must block promotion");
  assert.equal(sent.length, 0);

  // 3) Hard gate: open needs-you blocks continuation even after unhold.
  await unhold({ project: "site" }, opts);
  const gatedLoop = makeLoop({ openNeedsYou: async () => true });
  assert.deepEqual(await gatedLoop.tick(), []);
  assert.equal(sent.length, 0);

  // 4) Hard gate: pendingPermissions on any lane agent blocks continuation.
  setAgents([mkLead("lead-1", { pendingPermissions: [{ id: "perm-1" }] })]);
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 0);

  // 5) Spend cap blocks promotion/wake of over-budget work.
  await setStudioCaps({ project: "site", spendCapUsd: 1 }, opts);
  await recordWorkSpend(jobD.workId, { usd: 2 }, opts);
  const overBudget = await createWork({ ...scope, kind: "explore", state: "queued", nextAction: "explore over cap" }, opts);
  setAgents([lead]);
  assert.deepEqual(await loop.tick(), []);
  assert.equal(getWork(overBudget.workId, opts).state, "queued", "spend cap must block promotion");
  assert.equal(sent.length, 0);

  // 6) Classic lane is untouched by one-chat-continuity.
  await setStudioCaps({ project: "site", spendCapUsd: null }, opts);
  const classicWork = await createWork({ project: "site", lane: "web", kind: "deliver", state: "active", nextAction: "classic work" }, opts);
  setAgents([mkLead("web-lead", { lane: "web" })]);
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 0);
  assert.equal(getWork(classicWork.workId, opts).state, "active");

  // 7) Mid-tick flip to classic aborts send cleanly.
  const freshLoop = makeLoop({
    freshAgent: async (id) => {
      await patchTeamsRegistryAsync({ op: "setLaneController", teamId: "site", laneId: "art", controller: "classic" }, opts.homeDir);
      return mkLead(id);
    },
  });
  setAgents([lead]);
  assert.deepEqual(await freshLoop.tick(), []);
  assert.equal(sent.length, 0);
});

test("findUnattendedActiveWork matches tagged workers and conservatively accounts for untagged running workers", () => {
  const a = { workId: "wrk_a", writerProvenance: [] };
  const b = { workId: "wrk_b", writerProvenance: [] };
  const c = { workId: "wrk_c", writerProvenance: [] };
  const wA = { id: "w-a", labels: { "vs.work-id": "wrk_a" } };
  const wUntagged = { id: "w-u", labels: {} };

  assert.deepEqual(findUnattendedActiveWork([a, b], [wA]).map((w) => w.workId), ["wrk_b"]);
  assert.deepEqual(findUnattendedActiveWork([a, b], [wA, wUntagged]).map((w) => w.workId), []);
  assert.deepEqual(findUnattendedActiveWork([a, b, c], [wA, wUntagged]).map((w) => w.workId), ["wrk_c"]);
});

test("M1: real restart-drain exclusion blocks boot recovery and continuation wake until restart completes", async (t) => {
  const { homeDir, opts, sent, setAgents, makeLoop } = setup(t);
  const nowMs = Date.now();
  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "do not wake while drained" }, opts);
  const lead = mkLead("lead-1", { extraLabels: { "vs.handoff-from": "lead-0" } });
  setAgents([lead]);

  // Queue a pending owner-reply recovery block on disk too.
  await withReplyLane({ teamId: "site", laneId: "art", baseHome: homeDir }, async (lane) => {
    await lane.deliver({
      kind: "adopt",
      agent: lead,
      chips: "# Context chips (art)\n- boot block",
      text: "Adopted.\n",
      send: async () => { throw new Error("interrupted"); },
    }).catch(() => {});
  });

  // Real restart-request.json marking lead-1 drained (no injected isDrained override).
  const reqFile = join(homeDir, "restart-request.json");
  writeFileSync(
    reqFile,
    JSON.stringify({
      current: {
        id: "rr-1",
        state: "draining",
        mode: "full",
        requestedAt: new Date(nowMs - 5_000).toISOString(),
        deadline: new Date(nowMs + 10 * 60_000).toISOString(),
        drained: { "lead-1": { at: new Date(nowMs - 1_000).toISOString() } },
      },
    }),
    "utf8",
  );

  const loop = makeLoop({ now: () => nowMs, openNeedsYou: undefined });
  assert.deepEqual(await loop.tick(), [], "drained lead must not be woken for boot recovery or continuation");
  assert.equal(sent.length, 0);

  // Mid-tick drain right before wake also aborts send cleanly.
  writeFileSync(reqFile, JSON.stringify({ current: null }), "utf8");
  // First clear the pending reply so we exercise the continuation pre-send drain check.
  const loopClear = makeLoop({ now: () => nowMs, openNeedsYou: undefined });
  const rBoot = await loopClear.tick();
  assert.equal(rBoot.length, 1);
  assert.equal(rBoot[0].action, "restart-reply");
  assert.equal(sent.length, 1);

  const midTickDrainLoop = makeLoop({
    now: () => nowMs + 1_000,
    openNeedsYou: undefined,
    freshAgent: async (id) => {
      writeFileSync(
        reqFile,
        JSON.stringify({
          current: {
            id: "rr-2",
            state: "draining",
            mode: "full",
            requestedAt: new Date(nowMs).toISOString(),
            deadline: new Date(nowMs + 10 * 60_000).toISOString(),
            drained: { "lead-1": { at: new Date(nowMs + 500).toISOString() } },
          },
        }),
        "utf8",
      );
      return mkLead(id);
    },
  });
  assert.deepEqual(await midTickDrainLoop.tick(), [], "mid-tick restart drain must abort continuation send");
  assert.equal(sent.length, 1);

  // Once the restart finishes (matching restart record written), continuation resumes.
  writeFileSync(
    join(homeDir, "restart-2027-01-01T00-00-00-000Z.json"),
    JSON.stringify({ requestId: "rr-2", mode: "full", finishedAt: new Date(nowMs + 2_000).toISOString(), ok: true }),
    "utf8",
  );
  const afterRestart = makeLoop({ now: () => nowMs + 3_000, openNeedsYou: undefined });
  const rAfter = await afterRestart.tick();
  assert.equal(rAfter.length, 1);
  assert.equal(rAfter[0].action, "continue");
  assert.deepEqual(rAfter[0].workIds, [jobA.workId]);
  assert.equal(sent.length, 2);
});

test("M2 (P2): real needs-you & permission hard gates scope to affected work without bypass or blocking unrelated items", async (t) => {
  const { homeDir, opts, sent, setAgents, makeLoop } = setup(t);
  const nowMs = Date.now();

  const gatedJob = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "approve spend for idea-999" }, opts);
  const unrelatedJob = await createWork({ ...scope, kind: "explore", state: "active", nextAction: "build unrelated preview" }, opts);
  const lead = mkLead("lead-1");
  setAgents([lead]);

  // Write a real work-scoped needs-you entry to the lane log (NO openNeedsYou override).
  appendVsLogEntry(
    { teamId: "site", laneId: "art", agent: "lead-1", type: "needs-you", text: "approve spend for idea-999", ts: new Date(nowMs - 1_000).toISOString() },
    { homeDir },
  );

  const loop = makeLoop({ now: () => nowMs, openNeedsYou: undefined });
  const res1 = await loop.tick();
  assert.equal(res1.length, 1, "unrelated active work must advance despite work-scoped needs-you");
  assert.deepEqual(res1[0].workIds, [unrelatedJob.workId], "only unrelated work wakes; gated idea-999 work must not bypass");
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, new RegExp(unrelatedJob.workId));
  assert.doesNotMatch(sent[0].text, new RegExp(`ready to advance.*${gatedJob.workId}`));

  // Tagged worker with pendingPermissions gates ONLY its own work item, not unrelated work.
  const permJob = await createWork({ ...scope, kind: "explore", state: "active", nextAction: "second unrelated job" }, opts);
  const wPerm = mkWorker("w-perm", { status: "running", workId: unrelatedJob.workId });
  wPerm.pendingPermissions = [{ id: "perm-99" }];
  setAgents([lead, wPerm]);
  const res2 = await loop.tick();
  assert.equal(res2.length, 1);
  assert.deepEqual(res2[0].workIds, [permJob.workId]);

  // Lane-wide needs-you (no idea/work/proposal ref) blocks the ENTIRE lane.
  appendVsLogEntry(
    { teamId: "site", laneId: "art", agent: "lead-1", type: "needs-you", text: "Need prod API secret for deploy", ts: new Date(nowMs + 1_000).toISOString() },
    { homeDir },
  );
  setAgents([lead]);
  const loopLaneWide = makeLoop({ now: () => nowMs + 2_000, openNeedsYou: undefined, stateFile: null });
  assert.deepEqual(await loopLaneWide.tick(), [], "lane-wide needs-you must block all work in the lane");
  assert.equal(sent.length, 2);
});

test("M3 (P1): bounded rearm with exponential backoff after no-progress idle and single Overlord escalation (no endless wakes)", async (t) => {
  const { opts, sent, logs, setAgents, makeLoop } = setup(t, {
    lanes: [
      { id: "site", isHub: true, controller: "one-chat" },
      { id: "art", controller: "one-chat" },
      { id: "web", controller: "classic" },
    ],
  });
  let clock = 1_700_000_000_000;

  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "stalled job" }, opts);
  const hubLead = mkLead("lead-hub", { lane: "site", status: "idle" });
  setAgents([hubLead, mkLead("lead-1", { status: "idle" })]);

  const loop = makeLoop({
    now: () => clock,
    rearmBaseMs: 5 * 60_000,
    rearmMaxMs: 30 * 60_000,
    maxWakeAttempts: 3,
  });

  // Attempt 1 (initial wake).
  const r1 = await loop.tick();
  assert.equal(r1.length, 1);
  assert.equal(r1[0].action, "continue");
  assert.equal(r1[0].attempt, 1);
  assert.equal(sent.filter((s) => s.id === "lead-1").length, 1);

  // Lead turns busy then idle again without changing jobA -> before 5m backoff, no wake.
  setAgents([hubLead, mkLead("lead-1", { status: "running" })]);
  assert.deepEqual(await loop.tick(), []);
  setAgents([hubLead, mkLead("lead-1", { status: "idle" })]);
  clock += 4 * 60_000;
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.filter((s) => s.id === "lead-1").length, 1);

  // At +5m: attempt 2 (rearm 1).
  clock += 1 * 60_000;
  const r2 = await loop.tick();
  assert.equal(r2.length, 1);
  assert.equal(r2[0].action, "rearm");
  assert.equal(r2[0].attempt, 2);
  assert.equal(sent.filter((s) => s.id === "lead-1").length, 2);
  assert.match(sent[1].text, /re-arm 2\/3/);

  // Backoff doubles to 10m -> at +9m, no wake; at +10m, attempt 3 (rearm 2).
  clock += 9 * 60_000;
  assert.deepEqual(await loop.tick(), []);
  clock += 1 * 60_000;
  const r3 = await loop.tick();
  assert.equal(r3.length, 1);
  assert.equal(r3[0].action, "rearm");
  assert.equal(r3[0].attempt, 3);
  assert.equal(sent.filter((s) => s.id === "lead-1").length, 3);

  // After maxWakeAttempts (3), backoff doubles to 20m -> delivers escalation ONCE to hub/Overlord, no 4th wake.
  clock += 20 * 60_000;
  const r4 = await loop.tick();
  assert.equal(r4.length, 1);
  assert.equal(r4[0].action, "escalate");
  assert.equal(r4[0].delivered, true);
  assert.equal(r4[0].recipientId, "lead-hub");
  assert.equal(r4[0].attempts, 3);
  assert.deepEqual(r4[0].workIds, [jobA.workId]);
  assert.equal(sent.filter((s) => s.id === "lead-1").length, 3, "escalation must not send an endless wake to stalled lead");
  const hubAlerts = sent.filter((s) => s.id === "lead-hub");
  assert.equal(hubAlerts.length, 1, "escalation must be delivered once to hub/Overlord");
  assert.match(hubAlerts[0].text, new RegExp(jobA.workId));
  assert.ok(logs.some((l) => l.type === "blocker" && l.text.includes("one-chat-stalled") && l.refs?.includes(jobA.workId)));

  // 6 hours later: still 0 additional wakes and 0 duplicate escalations.
  clock += 6 * 60 * 60_000;
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.filter((s) => s.id === "lead-1").length, 3);
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 1);
});

test("M4 (P5): routes project work without feature leads to single project lead preserving scope without persistent lane conversion", async (t) => {
  const { homeDir, opts, sent, writeTeams, setAgents, makeLoop } = setup(t);
  writeTeams([
    {
      id: "site",
      name: "Site",
      controller: "one-chat",
      paths: ["/tmp/site"],
      lanes: [
        { id: "site", name: "Site Hub", isHub: true },
        { id: "legacy", name: "Legacy Classic", controller: "classic" },
      ],
    },
  ]);
  const teamsBefore = readFileSync(join(homeDir, "teams.json"), "utf8");

  // Active work in unregistered/leadless lane "feat" + idle untagged worker in "feat".
  const featJob = await createWork({ project: "site", lane: "feat", kind: "deliver", state: "active", nextAction: "advance feat scope" }, opts);
  // Active work in explicit classic lane "legacy" must stay untouched.
  await createWork({ project: "site", lane: "legacy", kind: "explore", state: "active", nextAction: "classic stays untouched" }, opts);

  const hubLead = mkLead("lead-hub", { lane: "site", status: "idle" });
  const idleUntaggedWorker = mkWorker("w-idle", { status: "idle", lane: "feat", parentId: "lead-hub" });
  setAgents([hubLead, idleUntaggedWorker]);

  const loop = makeLoop({ openNeedsYou: undefined });
  const res = await loop.tick();
  assert.equal(res.length, 1, "single project lead must wake for leadless One Chat work");
  assert.equal(res[0].leadId, "lead-hub");
  assert.equal(res[0].laneId, "site");
  assert.deepEqual(res[0].workIds, [featJob.workId]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /\[lane=feat\]/);
  assert.match(sent[0].text, /lane=feat/);
  assert.doesNotMatch(sent[0].text, /classic stays untouched/);

  // Verify NO persistent lane conversion occurred in teams.json.
  assert.equal(readFileSync(join(homeDir, "teams.json"), "utf8"), teamsBefore);
});

test("L1 (P3): pre-send fresh snapshot aborts duplicate dispatch and includes newly started sibling workers in chips", async (t) => {
  const { opts, sent, setAgents, getAgents, makeLoop } = setup(t);
  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "job A" }, opts);
  const jobB = await createWork({ ...scope, kind: "explore", state: "active", nextAction: "job B" }, opts);
  const lead = mkLead("lead-1");

  // Case A: worker starts for jobA mid-tick (while jobB already has w-b) -> duplicate dispatch aborted.
  const wB = mkWorker("w-b", { status: "running", workId: jobB.workId });
  setAgents([lead, wB]);
  let listCalls = 0;
  const loopAbort = makeLoop({
    stateFile: null,
    listAgents: async () => {
      listCalls += 1;
      if (listCalls >= 2) {
        return [...getAgents(), mkWorker("w-a-mid", { status: "running", workId: jobA.workId })];
      }
      return getAgents();
    },
  });
  assert.deepEqual(await loopAbort.tick(), [], "worker started mid-tick for same job must abort send");
  assert.equal(sent.length, 0);

  // Case B: sibling worker starts for jobB mid-tick -> send proceeds for jobA AND chips include w-b-mid.
  setAgents([lead]);
  let listCalls2 = 0;
  const loopChips = makeLoop({
    stateFile: null,
    listAgents: async () => {
      listCalls2 += 1;
      if (listCalls2 >= 2) {
        return [lead, mkWorker("w-b-mid", { status: "running", workId: jobB.workId })];
      }
      return [lead];
    },
  });
  const res = await loopChips.tick();
  assert.equal(res.length, 1);
  assert.deepEqual(res[0].workIds, [jobA.workId]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /- worker w-b-mid/, "freshly started worker must appear in context chips");
});

test("H1 (rn-8174ce595372): tagged idle finished worker cannot hide job forever (bounded grace, backoff rearm, single Overlord escalation over 10h fake clock, no live duplication, preserves holds)", async (t) => {
  const { opts, sent, logs, setAgents, makeLoop } = setup(t, {
    lanes: [
      { id: "site", isHub: true, controller: "one-chat" },
      { id: "art", controller: "one-chat" },
      { id: "web", controller: "classic" },
    ],
  });
  let clock = 1_700_000_000_000;

  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "job A" }, opts);
  const hubLead = mkLead("lead-hub", { lane: "site", status: "idle" });
  const lead = mkLead("lead-1");
  const loop = makeLoop({
    now: () => clock,
    rearmBaseMs: 5 * 60_000,
    rearmMaxMs: 30 * 60_000,
    maxWakeAttempts: 3,
    workerIdleGraceMs: 2 * 60_000,
  });

  // 1) Actively running/working/waiting/compacting tagged worker covers its job (never duplicates live work).
  for (const status of ["running", "working", "waiting", "compacting"]) {
    setAgents([hubLead, lead, mkWorker(`w-${status}`, { status, workId: jobA.workId })]);
    assert.deepEqual(await loop.tick(), [], `active tagged worker in status=${status} must cover its job`);
  }
  assert.equal(sent.length, 0);

  // Worker tagged for jobB whose id appears in jobA.writerProvenance must NOT cover jobA.
  const a = { workId: "wrk_a", lane: "art", writerProvenance: [{ agentId: "w-1" }] };
  const b = { workId: "wrk_b", lane: "art", writerProvenance: [] };
  const wBusyOnB = mkWorker("w-1", { status: "running", workId: "wrk_b" });
  assert.deepEqual(findUnattendedActiveWork([a, b], [wBusyOnB]).map((w) => w.workId), ["wrk_a"]);

  // Worker with a finished dispatch attempt outcome and status=idle does NOT cover even within grace.
  const aFinished = {
    workId: "wrk_fin",
    lane: "art",
    dispatch: { attempts: [{ agentId: "w-fin", outcome: "done" }] },
  };
  const wFin = { ...mkWorker("w-fin", { status: "idle", workId: "wrk_fin" }), lastProgressAt: new Date(clock).toISOString() };
  assert.deepEqual(
    findUnattendedActiveWork([aFinished], [wFin], { nowMs: clock, workerIdleGraceMs: 2 * 60_000 }).map((w) => w.workId),
    ["wrk_fin"],
    "finished dispatch attempt must not hide active work",
  );

  // 2) Tagged worker finishes turn -> status=idle: bounded 2m grace prevents immediate wake, then wakes/rearms/escalates.
  const idleWorker = { ...mkWorker("w-idle-a", { status: "idle", workId: jobA.workId }), lastProgressAt: new Date(clock).toISOString() };
  setAgents([hubLead, lead, idleWorker]);

  // Within 2m grace -> no premature wake.
  assert.deepEqual(await loop.tick(), [], "within bounded idle grace, tagged worker temporarily covers job");
  clock += 60_000;
  assert.deepEqual(await loop.tick(), [], "still within 2m grace");
  assert.equal(sent.length, 0);

  // Grace expires at +2m -> attempt 1 (continue).
  clock += 60_000;
  const r1 = await loop.tick();
  assert.equal(r1.length, 1);
  assert.equal(r1[0].action, "continue");
  assert.equal(r1[0].attempt, 1);
  assert.deepEqual(r1[0].workIds, [jobA.workId]);
  assert.equal(sent.filter((s) => s.id === "lead-1").length, 1);

  // Backoff 5m -> attempt 2 (rearm 2/3).
  clock += 5 * 60_000;
  const r2 = await loop.tick();
  assert.equal(r2.length, 1);
  assert.equal(r2[0].action, "rearm");
  assert.equal(r2[0].attempt, 2);
  assert.equal(sent.filter((s) => s.id === "lead-1").length, 2);

  // Backoff 10m -> attempt 3 (rearm 3/3).
  clock += 10 * 60_000;
  const r3 = await loop.tick();
  assert.equal(r3.length, 1);
  assert.equal(r3[0].action, "rearm");
  assert.equal(r3[0].attempt, 3);
  assert.equal(sent.filter((s) => s.id === "lead-1").length, 3);

  // Backoff 20m -> single delivered Overlord escalation, no 4th wake.
  clock += 20 * 60_000;
  const r4 = await loop.tick();
  assert.equal(r4.length, 1);
  assert.equal(r4[0].action, "escalate");
  assert.equal(r4[0].delivered, true);
  assert.equal(r4[0].recipientId, "lead-hub");
  assert.equal(r4[0].attempts, 3);
  assert.deepEqual(r4[0].workIds, [jobA.workId]);
  assert.equal(sent.filter((s) => s.id === "lead-1").length, 3);
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 1);
  assert.ok(logs.some((l) => l.type === "blocker" && l.text.includes("one-chat-stalled") && l.refs?.includes(jobA.workId)));

  // Advance 10h fake clock in 30m steps -> 0 extra wakes and 0 duplicate escalations.
  for (let i = 0; i < 20; i += 1) {
    clock += 30 * 60_000;
    assert.deepEqual(await loop.tick(), [], `no extra wake/escalation during 10h window (step ${i + 1})`);
  }
  assert.equal(sent.filter((s) => s.id === "lead-1").length, 3);
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 1);

  // 3) Project hold is NEVER overridden even when tagged worker has been idle past grace.
  const jobHeld = await createWork({ ...scope, kind: "explore", state: "active", nextAction: "held job" }, opts);
  await holdHere({ project: "site" }, opts);
  const oldIdleWorker = { ...mkWorker("w-old-idle", { status: "idle", workId: jobHeld.workId }), lastProgressAt: new Date(clock - 10 * 60_000).toISOString() };
  setAgents([hubLead, lead, oldIdleWorker]);
  const holdLoop = makeLoop({ now: () => clock, stateFile: null });
  assert.deepEqual(await holdLoop.tick(), [], "project hold must never be overridden by idle worker expiry");
  assert.equal(sent.filter((s) => s.id === "lead-1").length, 3);
  await unhold({ project: "site" }, opts);

  // 4) If tagged worker resumes running, live work is never duplicated.
  setAgents([hubLead, lead, mkWorker("w-old-idle", { status: "running", workId: jobHeld.workId }), mkWorker("w-idle-a", { status: "running", workId: jobA.workId })]);
  assert.deepEqual(await holdLoop.tick(), [], "resumed running workers must never be duplicated");
  assert.equal(sent.filter((s) => s.id === "lead-1").length, 3);
});

test("M1 (rn-8174ce595372): stale lead vs.work-id must never narrow lane-wide owner question on A+B; only explicit refs or trusted worker tags scope", async (t) => {
  const { opts, sent, setAgents, makeLoop } = setup(t);
  const nowMs = Date.now();

  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "job A work" }, opts);
  const jobB = await createWork({ ...scope, kind: "explore", state: "active", nextAction: "job B work" }, opts);

  // Case 1: Lead has stale vs.work-id=jobA AND a lane-wide needs-you label (no explicit workId/idea/proposal ref).
  // Both A and B MUST be blocked.
  const leadStaleLaneWide = mkLead("lead-1", {
    extraLabels: {
      "vs.work-id": jobA.workId,
      "needs-you": "1",
      "needs-you-reason": "Need production API secret before continuing",
      "needs-you-at": new Date(nowMs - 1_000).toISOString(),
    },
  });
  setAgents([leadStaleLaneWide]);
  const loop = makeLoop({ now: () => nowMs, openNeedsYou: undefined, stateFile: null });
  assert.deepEqual(await loop.tick(), [], "stale lead vs.work-id must not narrow lane-wide owner question (A+B both blocked)");
  assert.equal(sent.length, 0);

  // Case 2: Lead has stale vs.work-id=jobA AND explicit ref to jobA in needs-you-reason -> scopes to jobA, jobB advances.
  const leadExplicitRef = mkLead("lead-1", {
    extraLabels: {
      "vs.work-id": jobA.workId,
      "needs-you": "1",
      "needs-you-reason": `Approve spend for ${jobA.workId}`,
      "needs-you-at": new Date(nowMs - 1_000).toISOString(),
    },
  });
  setAgents([leadExplicitRef]);
  const rExplicit = await loop.tick();
  assert.equal(rExplicit.length, 1);
  assert.deepEqual(rExplicit[0].workIds, [jobB.workId], "explicit ref in lead question scopes to jobA so jobB advances");
  assert.equal(sent.length, 1);

  // Case 3: Trusted worker-specific vs.work-id=jobA with needs-you label (no explicit ref) -> scopes to jobA, jobB advances.
  const cleanLead = mkLead("lead-1");
  const wTrusted = mkWorker("w-trusted", {
    status: "running",
    workId: jobA.workId,
    extraLabels: {
      "needs-you": "1",
      "needs-you-reason": "Need secret for this worker task",
      "needs-you-at": new Date(nowMs - 1_000).toISOString(),
    },
  });
  setAgents([cleanLead, wTrusted]);
  const loopWorker = makeLoop({ now: () => nowMs, openNeedsYou: undefined, stateFile: null });
  const rWorker = await loopWorker.tick();
  assert.equal(rWorker.length, 1);
  assert.deepEqual(rWorker[0].workIds, [jobB.workId], "trusted worker-specific work tag scopes to jobA so jobB advances");
  assert.equal(sent.length, 2);

  // Case 4: Worker with STALE/unknown vs.work-id (not in active/queued target work) and no explicit ref -> lane-wide block.
  const wStale = mkWorker("w-stale", {
    status: "running",
    workId: "wrk_retired_unknown",
    extraLabels: {
      "needs-you": "1",
      "needs-you-reason": "Need owner decision",
      "needs-you-at": new Date(nowMs - 1_000).toISOString(),
    },
  });
  setAgents([cleanLead, wStale]);
  const loopStaleWorker = makeLoop({ now: () => nowMs, openNeedsYou: undefined, stateFile: null });
  assert.deepEqual(await loopStaleWorker.tick(), [], "untrusted/stale worker vs.work-id must fall back to lane-wide block");
  assert.equal(sent.length, 2);
});

test("L1 (rn-8174ce595372): failed send for first destination is isolated and backed off so second destination still wakes cleanly without duplicate", async (t) => {
  const { opts, sent, setAgents, makeLoop } = setup(t, {
    lanes: [
      { id: "art", controller: "one-chat" },
      { id: "ops", controller: "one-chat" },
    ],
  });
  let clock = 1_700_000_000_000;

  const jobArt = await createWork({ project: "site", lane: "art", kind: "deliver", state: "active", nextAction: "art task" }, opts);
  const jobOps = await createWork({ project: "site", lane: "ops", kind: "explore", state: "active", nextAction: "ops task" }, opts);
  const leadArt = mkLead("lead-art", { lane: "art" });
  const leadOps = mkLead("lead-ops", { lane: "ops" });
  setAgents([leadArt, leadOps]);

  let failFirst = true;
  const loop = makeLoop({
    now: () => clock,
    sendFailBaseMs: 60_000,
    send: async (id, text, sendOpts) => {
      if (id === "lead-art" && failFirst) {
        throw new Error("transient runner transport error");
      }
      sent.push({ id, text, opts: sendOpts });
      return { delivered: true };
    },
  });

  // Tick 1: lead-art throws, lead-ops MUST still be woken without crashing the tick.
  const r1 = await loop.tick();
  assert.equal(r1.length, 1);
  assert.equal(r1[0].leadId, "lead-ops");
  assert.deepEqual(r1[0].workIds, [jobOps.workId]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, "lead-ops");

  // Immediate tick within backoff: lead-art is backed off (not spammed every 15s), lead-ops not duplicated.
  failFirst = false;
  clock += 15_000;
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 1);

  // After backoff elapses (60s) and transport recovered -> lead-art wakes cleanly, lead-ops is NOT duplicated.
  clock += 45_000;
  const r2 = await loop.tick();
  assert.equal(r2.length, 1);
  assert.equal(r2[0].leadId, "lead-art");
  assert.deepEqual(r2[0].workIds, [jobArt.workId]);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].id, "lead-art");
});

test("L2 (rn-8174ce595372): empty boot roster after restart cannot wipe durable retry/escalation history", async (t) => {
  const { homeDir, opts, sent, setAgents, makeLoop } = setup(t, {
    lanes: [
      { id: "site", isHub: true, controller: "one-chat" },
      { id: "art", controller: "one-chat" },
      { id: "web", controller: "classic" },
    ],
  });
  let clock = 1_700_000_000_000;
  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "durable job" }, opts);
  const hubLead = mkLead("lead-hub", { lane: "site" });
  const lead = mkLead("lead-1");
  setAgents([hubLead, lead]);

  const loop1 = makeLoop({
    now: () => clock,
    rearmBaseMs: 5 * 60_000,
    rearmMaxMs: 30 * 60_000,
    maxWakeAttempts: 2,
  });

  // Reach attempt 2 and Overlord escalation before restart.
  assert.equal((await loop1.tick())[0].attempt, 1);
  clock += 5 * 60_000;
  assert.equal((await loop1.tick())[0].attempt, 2);
  clock += 10 * 60_000;
  const esc = await loop1.tick();
  assert.equal(esc[0].action, "escalate");
  assert.equal(esc[0].delivered, true);
  assert.equal(esc[0].recipientId, "lead-hub");
  assert.equal(sent.filter((s) => s.id === "lead-1").length, 2);
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 1);

  // Server restarts -> new continuity instance boots while runner roster is temporarily empty [].
  clock += 5_000;
  setAgents([]);
  const loop2 = makeLoop({
    now: () => clock,
    rearmBaseMs: 5 * 60_000,
    rearmMaxMs: 30 * 60_000,
    maxWakeAttempts: 2,
  });
  assert.deepEqual(await loop2.tick(), []);

  // Durable state file MUST still preserve per-work retry/escalation record.
  const persisted = JSON.parse(readFileSync(join(homeDir, "runner", "one-chat-continuity.json"), "utf8"));
  const keyA = `site::${jobA.workId}`;
  assert.ok(persisted.workNotified?.[keyA], "empty boot roster must not wipe durable per-work retry history");
  assert.ok(persisted.workNotified[keyA].escalatedAt != null, "escalatedAt must survive empty boot roster");

  // Roster populates after boot -> must NOT re-wake or duplicate escalation.
  clock += 15_000;
  setAgents([hubLead, lead]);
  assert.deepEqual(await loop2.tick(), [], "populated roster after empty boot must preserve escalation and not re-wake");
  assert.equal(sent.filter((s) => s.id === "lead-1").length, 2);
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 1);
  assert.equal(getWork(jobA.workId, opts).state, "active");
});

test("L3 (rn-8174ce595372): emits bounded one-chat-unrouted metric without spamming across repeated ticks", async (t) => {
  const { opts, logs, writeTeams, setAgents, makeLoop } = setup(t);
  let clock = 1_700_000_000_000;
  writeTeams([
    {
      id: "site",
      name: "Site",
      controller: "one-chat",
      paths: ["/tmp/site"],
      lanes: [
        { id: "art", controller: "one-chat" },
        { id: "ops", controller: "one-chat" },
      ],
    },
  ]);

  // Two feature leads (no hub/project lead) + eligible active work in leadless lane "feat" -> unrouted.
  const unroutedJob = await createWork({ project: "site", lane: "feat", kind: "deliver", state: "active", nextAction: "unrouted work" }, opts);
  setAgents([mkLead("lead-art", { lane: "art" }), mkLead("lead-ops", { lane: "ops" })]);

  const loop = makeLoop({ now: () => clock, stateFile: null });
  await loop.tick();

  const unroutedMetrics = () => logs.filter((l) => l.type === "metric" && l.text.includes("one-chat-unrouted"));
  assert.equal(unroutedMetrics().length, 1, "must emit one-chat-unrouted metric once");
  assert.match(unroutedMetrics()[0].text, new RegExp(unroutedJob.workId));

  // Repeated ticks over 2 hours with unchanged unrouted work must NOT spam additional metrics.
  for (let i = 0; i < 8; i += 1) {
    clock += 15 * 60_000;
    await loop.tick();
  }
  assert.equal(unroutedMetrics().length, 1, "unrouted metric must be bounded and not spam on every tick");
});

test("L3 (P6 + allocate churn + leader selection): persists wake state across restart, avoids no-op allocate writes, and picks live successor over capped lead", async (t) => {
  const { opts, sent, setAgents, makeLoop } = setup(t);
  const nowMs = Date.now();
  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "active A" }, opts);
  const jobD = await createWork({ ...scope, kind: "deliver", state: "queued", nextAction: "capped D" }, opts);

  // 1) Leader selection: old capped lead listed BEFORE live successor -> picks successor immediately.
  const oldCapped = mkLead("lead-1", { extraLabels: { ord: "1", [CAPPED_HANDOFF_LABEL]: "1" } });
  const successor = mkLead("lead-2", { extraLabels: { ord: "2", "vs.handoff-from": "lead-1" } });
  assert.equal(selectLiveLead([oldCapped, successor], [oldCapped, successor])?.id, "lead-2");

  // 2) Allocate churn: while jobA occupies the 1 deliver slot, allocate is NOT called for capped jobD.
  let allocateCalls = 0;
  setAgents([oldCapped, successor]);
  const instance1 = makeLoop({
    now: () => nowMs,
    allocate: async (input, allocOpts) => {
      allocateCalls += 1;
      return allocateSlots(input, allocOpts);
    },
  });
  const res1 = await instance1.tick();
  assert.equal(res1.length, 1);
  assert.equal(res1[0].leadId, "lead-2", "must wake successor instead of skipping lane");
  assert.deepEqual(res1[0].workIds, [jobA.workId]);
  assert.equal(allocateCalls, 0, "must not call allocate when queued deliver job cannot fit studio cap");
  assert.equal(getWork(jobD.workId, opts).state, "queued");
  assert.equal(sent.length, 1);

  // 3) P6: Brand-new continuity instance after restart with same baseHome does NOT repeat wake.
  const instance2 = makeLoop({ now: () => nowMs + 10_000 });
  assert.deepEqual(await instance2.tick(), [], "post-restart instance must restore persisted wake state and not repeat wake");
  assert.equal(sent.length, 1);
});

test("H1 + L2 (rn-f6f89ae681c2): S3 10h 15s-tick ping-pong (no timestamps) stays <=3 normal wakes + 1 delivered Overlord escalation across coverage, restart, unrelated work churn, and resets on fresh progress", async (t) => {
  const { homeDir, opts, sent, logs, setAgents, makeLoop } = setup(t, {
    lanes: [
      { id: "site", isHub: true, controller: "one-chat" },
      { id: "art", controller: "one-chat" },
    ],
  });
  let clock = 1_700_000_000_000;
  const startClock = clock;
  const TICK_MS = 15_000;
  const TEN_HOURS_TICKS = (10 * 60 * 60_000) / TICK_MS; // 2400 ticks

  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "blocked on capped reviewer" }, opts);
  const hubLead = mkLead("lead-hub", { lane: "site", status: "idle" });
  const artLead = mkLead("lead-art", { lane: "art", status: "idle" });

  // Tagged worker with NO timestamps (mirrors real runner listAgents for idle workers).
  let workerRunningUntil = 0;
  const makeRoster = () => {
    const wStatus = clock < workerRunningUntil ? "running" : "idle";
    return [hubLead, artLead, mkWorker("w-s3", { status: wStatus, workId: jobA.workId, parentId: "lead-art" })];
  };
  setAgents(makeRoster());

  const makeS3Loop = () =>
    makeLoop({
      now: () => clock,
      rearmBaseMs: 5 * 60_000,
      rearmMaxMs: 30 * 60_000,
      maxWakeAttempts: 3,
      workerIdleGraceMs: 2 * 60_000,
      send: async (id, text, sendOpts) => {
        sent.push({ id, text, opts: sendOpts, at: clock });
        // Each normal wake to lead-art causes the worker to run for ~2 minutes then go idle again (no work progress).
        if (id === "lead-art") {
          workerRunningUntil = clock + 2 * 60_000;
        }
        return { delivered: true };
      },
    });

  let loop = makeS3Loop();
  let churnJob = null;

  for (let i = 0; i <= TEN_HOURS_TICKS; i += 1) {
    const elapsedMin = (clock - startClock) / 60_000;

    // Unrelated work churn at 12 min (during retry window) and 120 min (after escalation):
    // queued deliver jobs churn the queued set without changing jobA's progress.
    if (i === 48) {
      churnJob = await createWork({ ...scope, kind: "deliver", state: "queued", nextAction: "unrelated queued churn" }, opts);
    } else if (i === 52 && churnJob) {
      await retireWork(churnJob.workId, { outcome: "merged" }, opts);
    } else if (i === 480) {
      const churn2 = await createWork({ ...scope, kind: "deliver", state: "queued", nextAction: "post-esc queued churn" }, opts);
      await retireWork(churn2.workId, { outcome: "merged" }, opts);
    }

    // Server restarts at 10 min (mid-backoff) and 60 min (post-escalation) with empty boot roster on first tick.
    if (elapsedMin === 10 || elapsedMin === 60) {
      loop = makeS3Loop();
      setAgents([]);
      assert.deepEqual(await loop.tick(), []);
    }

    setAgents(makeRoster());
    await loop.tick();
    clock += TICK_MS;
  }

  const normalWakes = sent.filter((s) => s.id === "lead-art");
  const escalations = sent.filter((s) => s.id === "lead-hub");
  assert.ok(normalWakes.length <= 3, `expected <=3 normal wakes in 10h S3 ping-pong, got ${normalWakes.length}`);
  assert.equal(normalWakes.length, 3, "expected exactly 3 bounded normal wakes (1 continue + 2 rearms)");
  assert.match(normalWakes[1].text, /re-arm 2\/3/);
  assert.match(normalWakes[2].text, /re-arm 3\/3/);
  assert.equal(escalations.length, 1, "expected exactly 1 delivered Overlord escalation");
  assert.match(escalations[0].text, new RegExp(jobA.workId));
  assert.match(escalations[0].text, /blocked on capped reviewer/);
  assert.ok(
    logs.some((l) => l.type === "blocker" && l.text.includes("one-chat-stalled") && l.refs?.includes(jobA.workId)),
    "blocker log must carry actionable workId ref",
  );

  // Verify persisted state retains escalatedAt across restarts.
  const persisted = JSON.parse(readFileSync(join(homeDir, "runner", "one-chat-continuity.json"), "utf8"));
  assert.ok(persisted.workNotified?.[`site::${jobA.workId}`]?.escalatedAt != null);

  // Fresh meaningful progress on jobA resets retry budget cleanly -> lead-art wakes as fresh attempt 1.
  await checkpointWork(
    jobA.workId,
    { summary: "reviewer unblocked", nextAction: "land reviewed patch", verificationSha: "abc1234def5678" },
    opts,
  );
  workerRunningUntil = 0;
  setAgents(makeRoster());
  // Advance past 2m idle grace for w-s3 (w-s3 has been idle for hours, so already past grace).
  const rFresh = await loop.tick();
  assert.equal(rFresh.length, 1);
  assert.equal(rFresh[0].action, "continue");
  assert.equal(rFresh[0].attempt, 1);
  assert.deepEqual(rFresh[0].workIds, [jobA.workId]);
  assert.equal(sent.filter((s) => s.id === "lead-art").length, 4);
  assert.match(sent.at(-1).text, /land reviewed patch/);
});

test("H1 + L2 (rn-f6f89ae681c2): S3 10h 15s-tick ping-pong with stale lastProgressAt stays <=3 normal wakes + 1 delivered Overlord escalation (including restart)", async (t) => {
  const { opts, sent, setAgents, makeLoop } = setup(t, {
    lanes: [
      { id: "site", isHub: true, controller: "one-chat" },
      { id: "art", controller: "one-chat" },
    ],
  });
  let clock = 1_700_000_000_000;
  const startClock = clock;
  const staleProgressIso = new Date(clock - 60 * 60_000).toISOString();
  const TICK_MS = 15_000;
  const TEN_HOURS_TICKS = (10 * 60 * 60_000) / TICK_MS;

  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "stale progress job" }, opts);
  const hubLead = mkLead("lead-hub", { lane: "site", status: "idle" });
  const artLead = mkLead("lead-art", { lane: "art", status: "idle" });

  let workerRunningUntil = 0;
  const makeRoster = () => {
    const wStatus = clock < workerRunningUntil ? "running" : "idle";
    return [
      hubLead,
      artLead,
      {
        ...mkWorker("w-stale-ts", { status: wStatus, workId: jobA.workId, parentId: "lead-art" }),
        lastProgressAt: staleProgressIso,
      },
    ];
  };

  const makeStaleLoop = () =>
    makeLoop({
      now: () => clock,
      rearmBaseMs: 5 * 60_000,
      rearmMaxMs: 30 * 60_000,
      maxWakeAttempts: 3,
      workerIdleGraceMs: 2 * 60_000,
      send: async (id, text, sendOpts) => {
        sent.push({ id, text, opts: sendOpts, at: clock });
        if (id === "lead-art") {
          workerRunningUntil = clock + 2 * 60_000;
        }
        return { delivered: true };
      },
    });

  let loop = makeStaleLoop();
  for (let i = 0; i <= TEN_HOURS_TICKS; i += 1) {
    if ((clock - startClock) / 60_000 === 25) {
      loop = makeStaleLoop();
    }
    setAgents(makeRoster());
    await loop.tick();
    clock += TICK_MS;
  }

  const normalWakes = sent.filter((s) => s.id === "lead-art");
  const escalations = sent.filter((s) => s.id === "lead-hub");
  assert.ok(normalWakes.length <= 3, `stale lastProgressAt must stay <=3 normal wakes, got ${normalWakes.length}`);
  assert.equal(normalWakes.length, 3);
  assert.equal(escalations.length, 1);
  assert.match(escalations[0].text, new RegExp(jobA.workId));
});

test("idea-4675 (a): 10h 15s-tick loop with real checkpoint() writes of identical 'still blocked' progress stays at exactly 3 wakes + 1 escalation", async (t) => {
  const { opts, sent, logs, setAgents, makeLoop } = setup(t, {
    lanes: [
      { id: "site", isHub: true, controller: "one-chat" },
      { id: "art", controller: "one-chat" },
    ],
  });
  let clock = 1_700_000_000_000;
  const TICK_MS = 15_000;
  const TEN_HOURS_TICKS = (10 * 60 * 60_000) / TICK_MS; // 2400 ticks

  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "waiting on review" }, opts);
  await checkpointWork(jobA.workId, { summary: "still blocked", nextAction: "waiting on review" }, opts);
  const hubLead = mkLead("lead-hub", { lane: "site", status: "idle" });
  const artLead = mkLead("lead-art", { lane: "art", status: "idle" });
  setAgents([hubLead, artLead]);

  let pendingCheckpointAt = null;
  let realCheckpointWrites = 0;
  const loop = makeLoop({
    now: () => clock,
    rearmBaseMs: 5 * 60_000,
    rearmMaxMs: 30 * 60_000,
    maxWakeAttempts: 3,
    send: async (id, text, sendOpts) => {
      sent.push({ id, text, opts: sendOpts, at: clock });
      if (id === "lead-art") {
        // Mirror a woken lead saving an identical "still blocked" checkpoint ~1 min after each wake.
        pendingCheckpointAt = clock + 60_000;
      }
      return { delivered: true };
    },
  });

  for (let i = 0; i <= TEN_HOURS_TICKS; i += 1) {
    if (pendingCheckpointAt !== null && clock >= pendingCheckpointAt) {
      pendingCheckpointAt = null;
      await checkpointWork(jobA.workId, { summary: "still blocked", nextAction: "waiting on review" }, opts);
      realCheckpointWrites += 1;
    }
    await loop.tick();
    clock += TICK_MS;
  }

  const normalWakes = sent.filter((s) => s.id === "lead-art");
  const escalations = sent.filter((s) => s.id === "lead-hub");
  assert.equal(realCheckpointWrites, 3, "lead must have written real checkpoint() after each wake");
  assert.equal(getWork(jobA.workId, opts).checkpoints.length, 4, "initial + 3 repeated checkpoints persisted");
  assert.equal(normalWakes.length, 3, `expected exactly 3 bounded wakes despite updatedAt/count churn, got ${normalWakes.length}`);
  assert.match(normalWakes[1].text, /re-arm 2\/3/);
  assert.match(normalWakes[2].text, /re-arm 3\/3/);
  assert.equal(escalations.length, 1, "expected exactly 1 escalation");
  assert.match(escalations[0].text, new RegExp(jobA.workId));
  assert.equal(logs.filter((l) => l.type === "blocker" && l.text.includes("one-chat-stalled")).length, 1);
});

test("idea-4675 (b): genuine progress change (new lastPlayableRef or verificationSha) mid-run resets count to attempt 1 and re-bounds to 3 wakes + 1 escalation", async (t) => {
  for (const [label, progressPatch] of [
    ["lastPlayableRef", { summary: "still blocked", nextAction: "run final verification", lastPlayableRef: "playable-build-002" }],
    ["verificationSha", { summary: "still blocked", nextAction: "waiting on review", verificationSha: "deadbeef12345678" }],
  ]) {
    const { opts, sent, setAgents, makeLoop } = setup(t, {
      lanes: [
        { id: "site", isHub: true, controller: "one-chat" },
        { id: "art", controller: "one-chat" },
      ],
    });
    let clock = 1_700_000_000_000;
    const TICK_MS = 15_000;
    const TEN_HOURS_TICKS = (10 * 60 * 60_000) / TICK_MS;

    const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "waiting on review" }, opts);
    await checkpointWork(jobA.workId, { summary: "still blocked", nextAction: "waiting on review" }, opts);
    setAgents([mkLead("lead-hub", { lane: "site", status: "idle" }), mkLead("lead-art", { lane: "art", status: "idle" })]);

    let pendingCheckpoint = null;
    let wakesSeen = 0;
    let progressApplied = false;
    const wakeEvents = [];
    const loop = makeLoop({
      now: () => clock,
      rearmBaseMs: 5 * 60_000,
      rearmMaxMs: 30 * 60_000,
      maxWakeAttempts: 3,
      send: async (id, text, sendOpts) => {
        sent.push({ id, text, opts: sendOpts, at: clock });
        if (id === "lead-art") {
          wakesSeen += 1;
          wakeEvents.push({ num: wakesSeen, text, at: clock });
          if (wakesSeen === 2 && !progressApplied) {
            progressApplied = true;
            pendingCheckpoint = { at: clock + 60_000, patch: progressPatch };
          } else {
            pendingCheckpoint = { at: clock + 60_000, patch: progressApplied ? progressPatch : { summary: "still blocked", nextAction: "waiting on review" } };
          }
        }
        return { delivered: true };
      },
    });

    for (let i = 0; i <= TEN_HOURS_TICKS; i += 1) {
      if (pendingCheckpoint && clock >= pendingCheckpoint.at) {
        const { patch } = pendingCheckpoint;
        pendingCheckpoint = null;
        await checkpointWork(jobA.workId, patch, opts);
      }
      await loop.tick();
      clock += TICK_MS;
    }

    const normalWakes = sent.filter((s) => s.id === "lead-art");
    const escalations = sent.filter((s) => s.id === "lead-hub");
    assert.equal(normalWakes.length, 5, `${label}: expected 2 wakes before change + 3 bounded wakes after reset, got ${normalWakes.length}`);
    assert.match(wakeEvents[1].text, /re-arm 2\/3/, `${label}: wake 2 should be re-arm 2/3`);
    assert.doesNotMatch(wakeEvents[2].text, /re-arm/, `${label}: wake 3 after genuine progress must reset to attempt 1`);
    assert.match(wakeEvents[3].text, /re-arm 2\/3/, `${label}: wake 4 should re-arm 2/3 on new progress`);
    assert.match(wakeEvents[4].text, /re-arm 3\/3/, `${label}: wake 5 should re-arm 3/3 on new progress`);
    assert.equal(escalations.length, 1, `${label}: expected exactly 1 escalation after bounded retry on new progress`);
  }
});

test("idea-4675 (c): hub-only stall is visible to distinct global Overlord or owner-visible push path with no self-send and no needs-you", async (t) => {
  // 1) Feature Squad hub stalls while vibesquad Overlord is live -> delivered to vibesquad Overlord, no self-send.
  {
    const { homeDir, opts, sent, logs, setAgents, makeLoop } = setup(t, {
      lanes: [{ id: "site", isHub: true, controller: "one-chat" }],
    });
    writeFileSync(
      join(homeDir, "teams.json"),
      JSON.stringify({
        folders: [],
        teams: [
          { id: "site", name: "Site", paths: ["/tmp/site"], lanes: [{ id: "site", isHub: true, controller: "one-chat" }] },
          { id: "vibesquad", name: "VibeSquad", paths: ["/tmp/vs"], lanes: [{ id: "vibesquad", isHub: true, controller: "one-chat" }] },
        ],
      }),
      "utf8",
    );
    let clock = 1_700_000_000_000;
    const jobHub = await createWork({ project: "site", lane: "site", kind: "deliver", state: "active", nextAction: "site hub stalled" }, opts);
    const siteHubLead = mkLead("lead-site-hub", { team: "site", lane: "site", status: "idle" });
    const globalOverlord = mkLead("lead-vs-overlord", { team: "vibesquad", lane: "vibesquad", status: "idle", cwd: "/tmp/vs" });
    setAgents([siteHubLead, globalOverlord]);
    const ownerNotices = [];
    const loop = makeLoop({
      now: () => clock,
      rearmBaseMs: 5 * 60_000,
      maxWakeAttempts: 2,
      notifyOwner: async (payload) => { ownerNotices.push(payload); return { ok: true, sent: 1 }; },
    });

    assert.equal((await loop.tick())[0].attempt, 1);
    clock += 5 * 60_000;
    assert.equal((await loop.tick())[0].attempt, 2);
    clock += 10 * 60_000;
    const esc = await loop.tick();
    assert.equal(esc.length, 1);
    assert.equal(esc[0].action, "escalate");
    assert.equal(esc[0].delivered, true);
    assert.equal(esc[0].recipientId, "lead-vs-overlord");
    assert.equal(sent.filter((s) => s.id === "lead-site-hub").length, 2, "must NEVER self-send escalation to stalled hub lead");
    assert.equal(sent.filter((s) => s.id === "lead-vs-overlord").length, 1, "global Overlord must receive escalation once");
    assert.match(sent.find((s) => s.id === "lead-vs-overlord").text, new RegExp(jobHub.workId));
    assert.equal(ownerNotices.length, 0, "should not double-ping push when global Overlord received escalation");
    assert.equal(logs.filter((l) => l.type === "needs-you").length, 0, "must never create needs-you for stall");

    for (let i = 0; i < 8; i += 1) {
      clock += 15 * 60_000;
      assert.deepEqual(await loop.tick(), []);
    }
    assert.equal(sent.filter((s) => s.id === "lead-vs-overlord").length, 1);
  }

  // 2) Global hub (vibesquad/vibesquad) stalls -> delivered once via owner-visible push path, no self-send, no needs-you.
  {
    const { homeDir, opts, sent, logs, setAgents, makeLoop } = setup(t);
    writeFileSync(
      join(homeDir, "teams.json"),
      JSON.stringify({
        folders: [],
        teams: [{ id: "vibesquad", name: "VibeSquad", paths: ["/tmp/vs"], lanes: [{ id: "vibesquad", isHub: true, controller: "one-chat" }] }],
      }),
      "utf8",
    );
    let clock = 1_700_000_000_000;
    const jobOv = await createWork({ project: "vibesquad", lane: "vibesquad", kind: "deliver", state: "active", nextAction: "ov stalled" }, opts);
    setAgents([mkLead("lead-ov", { team: "vibesquad", lane: "vibesquad", status: "idle", cwd: "/tmp/vs" })]);
    const ownerNotices = [];
    const loop = makeLoop({
      now: () => clock,
      rearmBaseMs: 5 * 60_000,
      maxWakeAttempts: 2,
      notifyOwner: async (payload) => { ownerNotices.push(payload); return { ok: true, sent: 1 }; },
    });

    assert.equal((await loop.tick())[0].attempt, 1);
    clock += 5 * 60_000;
    assert.equal((await loop.tick())[0].attempt, 2);
    clock += 10 * 60_000;
    const esc = await loop.tick();
    assert.equal(esc.length, 1);
    assert.equal(esc[0].action, "escalate");
    assert.equal(esc[0].delivered, true);
    assert.equal(esc[0].reason, "owner-notice");
    assert.equal(esc[0].recipientId, "owner-push");
    assert.equal(sent.filter((s) => s.id === "lead-ov").length, 2, "must NEVER self-send escalation to stalled Overlord");
    assert.equal(ownerNotices.length, 1, "owner-visible notice must fire once");
    assert.equal(ownerNotices[0].kind, "stall");
    assert.match(ownerNotices[0].body, new RegExp(jobOv.workId));
    assert.equal(logs.filter((l) => l.type === "needs-you").length, 0, "must never create needs-you for stall");
    assert.ok(logs.some((l) => l.type === "blocker" && l.text.includes("owner-notice") && l.refs?.includes(jobOv.workId)));

    for (let i = 0; i < 8; i += 1) {
      clock += 15 * 60_000;
      assert.deepEqual(await loop.tick(), []);
    }
    assert.equal(ownerNotices.length, 1, "must not re-notify owner after delivery");
    assert.equal(sent.length, 2);
  }
});

test("idea-4675 (d): failed escalation send (throw, delivered:false, and restart) logs only one blocker per episode", async (t) => {
  const { opts, sent, logs, setAgents, makeLoop } = setup(t, {
    lanes: [
      { id: "site", isHub: true, controller: "one-chat" },
      { id: "art", controller: "one-chat" },
    ],
  });
  let clock = 1_700_000_000_000;
  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "esc fail dedup" }, opts);
  setAgents([mkLead("lead-hub", { lane: "site", status: "idle" }), mkLead("lead-art", { lane: "art", status: "idle" })]);

  let hubMode = "throw";
  let hubAttempts = 0;
  const buildLoop = () =>
    makeLoop({
      now: () => clock,
      rearmBaseMs: 5 * 60_000,
      maxWakeAttempts: 1,
      sendFailBaseMs: 60_000,
      sendFailMaxMs: 30 * 60_000,
      send: async (id, text, sendOpts) => {
        if (id === "lead-hub") {
          hubAttempts += 1;
          if (hubMode === "throw") throw new Error("runner 502");
          if (hubMode === "false") return { delivered: false };
        }
        sent.push({ id, text, opts: sendOpts, at: clock });
        return { delivered: true };
      },
    });

  let loop = buildLoop();
  assert.equal((await loop.tick())[0].attempt, 1);

  // Attempt 1: throws -> 1 failed blocker logged.
  clock += 5 * 60_000;
  assert.equal((await loop.tick())[0].action, "escalate-failed");
  assert.equal(hubAttempts, 1);
  assert.equal(logs.filter((l) => l.type === "blocker" && l.text.includes("delivery=failed")).length, 1);

  // Attempt 2: returns delivered:false after 60s backoff -> still only 1 failed blocker.
  hubMode = "false";
  clock += 60_000;
  assert.equal((await loop.tick())[0].action, "escalate-failed");
  assert.equal(hubAttempts, 2);
  assert.equal(logs.filter((l) => l.type === "blocker" && l.text.includes("delivery=failed")).length, 1);

  // Simulate server restart, then Attempt 3 throws after 120s backoff -> STILL only 1 failed blocker.
  loop = buildLoop();
  hubMode = "throw";
  clock += 120_000;
  assert.equal((await loop.tick())[0].action, "escalate-failed");
  assert.equal(hubAttempts, 3);
  assert.equal(logs.filter((l) => l.type === "blocker" && l.text.includes("delivery=failed")).length, 1);

  // Recovery after 240s backoff delivers escalation cleanly.
  hubMode = "ok";
  clock += 240_000;
  const ok = await loop.tick();
  assert.equal(ok[0].action, "escalate");
  assert.equal(ok[0].delivered, true);
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 1);
  assert.match(sent.find((s) => s.id === "lead-hub").text, new RegExp(jobA.workId));
  assert.equal(logs.filter((l) => l.type === "blocker" && l.text.includes("delivery=failed")).length, 1);
  assert.equal(logs.filter((l) => l.type === "blocker" && l.text.includes("delivery=delivered")).length, 1);
});

test("M1 (rn-f6f89ae681c2): hub-is-target avoids self-retrigger loop; unavailable/drained Overlord and failed alerts (502 / delivered:false) back off and deliver on recovery; production startOneChatContinuity path verified", async (t) => {
  // 1) Hub IS target: never self-sends escalation alert, marks terminal hub-is-target, no retrigger loop.
  {
    const { opts, sent, logs, setAgents, makeLoop } = setup(t, {
      lanes: [{ id: "site", isHub: true, controller: "one-chat" }],
    });
    let clock = 1_700_000_000_000;
    const jobHub = await createWork({ project: "site", lane: "site", kind: "deliver", state: "active", nextAction: "hub stalled job" }, opts);
    setAgents([mkLead("lead-hub", { lane: "site", status: "idle" })]);
    const loop = makeLoop({ now: () => clock, rearmBaseMs: 5 * 60_000, maxWakeAttempts: 2 });

    assert.equal((await loop.tick())[0].attempt, 1);
    clock += 5 * 60_000;
    assert.equal((await loop.tick())[0].attempt, 2);
    clock += 10 * 60_000;
    const esc = await loop.tick();
    assert.equal(esc.length, 1);
    assert.equal(esc[0].action, "escalate");
    assert.equal(esc[0].delivered, false);
    assert.equal(esc[0].reason, "hub-is-target");
    assert.equal(esc[0].recipientId, null);
    assert.equal(sent.length, 2, "must NEVER self-send escalation to stalled hub lead");
    assert.ok(logs.some((l) => l.type === "blocker" && l.text.includes("hub-is-target") && l.refs?.includes(jobHub.workId)));

    // Subsequent ticks over 2h must not self-retrigger.
    for (let i = 0; i < 8; i += 1) {
      clock += 15 * 60_000;
      assert.deepEqual(await loop.tick(), []);
    }
    assert.equal(sent.length, 2);
  }

  // 2) Unavailable Overlord -> deferred with bounded backoff, no 4th normal wake -> delivers once Overlord returns.
  {
    const { opts, sent, logs, setAgents, makeLoop } = setup(t, {
      lanes: [
        { id: "site", isHub: true, controller: "one-chat" },
        { id: "art", controller: "one-chat" },
      ],
    });
    let clock = 1_700_000_000_000;
    const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "wait for hub" }, opts);
    const artLead = mkLead("lead-art", { lane: "art", status: "idle" });
    setAgents([artLead]); // No live hub lead!
    const loop = makeLoop({ now: () => clock, rearmBaseMs: 5 * 60_000, maxWakeAttempts: 2, sendFailBaseMs: 60_000 });

    assert.equal((await loop.tick())[0].attempt, 1);
    clock += 5 * 60_000;
    assert.equal((await loop.tick())[0].attempt, 2);
    clock += 10 * 60_000;
    const def1 = await loop.tick();
    assert.equal(def1.length, 1);
    assert.equal(def1[0].action, "escalate-deferred");
    assert.equal(def1[0].delivered, false);
    assert.equal(def1[0].reason, "recipient-unavailable");
    assert.equal(sent.filter((s) => s.id === "lead-art").length, 2, "must not send 3rd normal wake when Overlord unavailable");
    assert.equal(logs.filter((l) => l.type === "blocker").length, 1);

    // Within 60s backoff: no retry spam.
    clock += 15_000;
    assert.deepEqual(await loop.tick(), []);

    // Overlord comes back online -> after backoff elapses, escalation delivers ONCE.
    setAgents([mkLead("lead-hub", { lane: "site", status: "idle" }), artLead]);
    clock += 45_000;
    const deliv = await loop.tick();
    assert.equal(deliv.length, 1);
    assert.equal(deliv[0].action, "escalate");
    assert.equal(deliv[0].delivered, true);
    assert.equal(deliv[0].recipientId, "lead-hub");
    assert.equal(sent.filter((s) => s.id === "lead-hub").length, 1);
    assert.match(sent.find((s) => s.id === "lead-hub").text, new RegExp(jobA.workId));
  }

  // 3) Failed alert to Overlord (502 throw then delivered:false) -> backs off without marking escalatedAt -> succeeds on recovery.
  {
    const { opts, sent, setAgents, makeLoop } = setup(t, {
      lanes: [
        { id: "site", isHub: true, controller: "one-chat" },
        { id: "art", controller: "one-chat" },
      ],
    });
    let clock = 1_700_000_000_000;
    const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "flaky alert" }, opts);
    const hubLead = mkLead("lead-hub", { lane: "site", status: "idle" });
    const artLead = mkLead("lead-art", { lane: "art", status: "idle" });
    setAgents([hubLead, artLead]);

    let hubMode = "throw";
    let hubSendAttempts = 0;
    const loop = makeLoop({
      now: () => clock,
      rearmBaseMs: 5 * 60_000,
      maxWakeAttempts: 1,
      sendFailBaseMs: 60_000,
      send: async (id, text, sendOpts) => {
        if (id === "lead-hub") {
          hubSendAttempts += 1;
          if (hubMode === "throw") throw new Error("runner 502");
          if (hubMode === "false") return { delivered: false };
        }
        sent.push({ id, text, opts: sendOpts });
        return { delivered: true };
      },
    });

    assert.equal((await loop.tick())[0].attempt, 1);
    clock += 5 * 60_000;
    const fail1 = await loop.tick();
    assert.equal(fail1[0].action, "escalate-failed");
    assert.equal(fail1[0].reason, "send-error");
    assert.equal(hubSendAttempts, 1);

    // Backed off for 60s -> 15s tick does NOT retry.
    clock += 15_000;
    assert.deepEqual(await loop.tick(), []);
    assert.equal(hubSendAttempts, 1);

    // At +60s, returns delivered:false -> backs off for 120s.
    hubMode = "false";
    clock += 45_000;
    const fail2 = await loop.tick();
    assert.equal(fail2[0].action, "escalate-failed");
    assert.equal(fail2[0].reason, "not-delivered");
    assert.equal(hubSendAttempts, 2);

    // At +60s (within 120s backoff), still skipped.
    hubMode = "ok";
    clock += 60_000;
    assert.deepEqual(await loop.tick(), []);
    assert.equal(hubSendAttempts, 2);

    // At +120s, succeeds ONCE and stops.
    clock += 60_000;
    const okEsc = await loop.tick();
    assert.equal(okEsc[0].action, "escalate");
    assert.equal(okEsc[0].delivered, true);
    assert.equal(okEsc[0].recipientId, "lead-hub");
    assert.equal(hubSendAttempts, 3);
    assert.equal(sent.filter((s) => s.id === "lead-art").length, 1);
    assert.equal(sent.filter((s) => s.id === "lead-hub").length, 1);
    assert.match(sent.find((s) => s.id === "lead-hub").text, new RegExp(jobA.workId));
  }

  // 4) Production startOneChatContinuity wiring: uses runner.sendAgentPrompt + real appendVsLogEntry with refs (no test-only callback).
  {
    const { homeDir, opts, setAgents } = setup(t, {
      lanes: [
        { id: "site", isHub: true, controller: "one-chat" },
        { id: "art", controller: "one-chat" },
      ],
    });
    let clock = 1_700_000_000_000;
    const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "prod path check" }, opts);
    const roster = [mkLead("lead-hub", { lane: "site", status: "idle" }), mkLead("lead-art", { lane: "art", status: "idle" })];
    setAgents(roster);

    const runnerSends = [];
    const runner = {
      listAgents: async () => roster,
      fetchAgent: async (id) => ({ agent: roster.find((a) => a.id === id) ?? null }),
      sendAgentPrompt: async (id, text, sendOpts) => {
        runnerSends.push({ id, text, opts: sendOpts });
        return { delivered: true };
      },
    };
    const svc = startOneChatContinuity({
      runner,
      rootDir: homeDir,
      baseHome: homeDir,
      bootDelayMs: 60 * 60_000,
      tickMs: 60 * 60_000,
      now: () => clock,
      rearmBaseMs: 5 * 60_000,
      maxWakeAttempts: 1,
      openNeedsYou: async () => false,
    });
    t.after(() => svc.stop());

    await svc.tick();
    clock += 5 * 60_000;
    const res = await svc.tick();
    assert.equal(res[0].action, "escalate");
    assert.equal(res[0].delivered, true);
    assert.equal(res[0].recipientId, "lead-hub");
    assert.equal(runnerSends.filter((s) => s.id === "lead-hub").length, 1);
    assert.match(runnerSends.find((s) => s.id === "lead-hub").text, new RegExp(jobA.workId));

    // Verify real lane log on disk contains blocker entry with refs=[jobA.workId].
    const logLines = readFileSync(join(homeDir, "logs", "site--art.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const blockerEntry = logLines.find((e) => e.type === "blocker" && e.text.includes("one-chat-stalled"));
    assert.ok(blockerEntry, "real lane log must contain blocker entry");
    assert.ok(Array.isArray(blockerEntry.refs) && blockerEntry.refs.includes(jobA.workId), "real lane log blocker must include workId in refs");
  }
});

test("L1 + L2 (rn-f6f89ae681c2): S4 10m 15s-tick send failures (502 throws and delivered:false) apply bounded backoff and isolate other destinations", async (t) => {
  for (const mode of ["throw-502", "delivered-false"]) {
    const { opts, sent, logs, setAgents, makeLoop } = setup(t, {
      lanes: [
        { id: "art", controller: "one-chat" },
        { id: "gfx", controller: "one-chat" },
      ],
    });
    let clock = 1_700_000_000_000;
    const jobArt = await createWork({ project: "site", lane: "art", kind: "deliver", state: "active", nextAction: "art failing" }, opts);
    const jobGfx = await createWork({ project: "site", lane: "gfx", kind: "explore", state: "active", nextAction: "gfx healthy" }, opts);
    setAgents([mkLead("lead-art", { lane: "art" }), mkLead("lead-gfx", { lane: "gfx" })]);

    let artAttempts = 0;
    let artFailing = true;
    const loop = makeLoop({
      now: () => clock,
      rearmBaseMs: 5 * 60_000,
      sendFailBaseMs: 60_000,
      sendFailMaxMs: 30 * 60_000,
      send: async (id, text, sendOpts) => {
        if (id === "lead-art" && artFailing) {
          artAttempts += 1;
          if (mode === "throw-502") throw new Error("runner 502");
          return { delivered: false };
        }
        sent.push({ id, text, opts: sendOpts, at: clock });
        return { delivered: true };
      },
    });

    // 10 minutes at 15-second ticks = 41 ticks (0:00 through 10:00 inclusive).
    // With 1m -> 2m -> 4m -> 8m backoff: attempts occur at 0:00, 1:00, 3:00, 7:00 => 4 attempts (NOT 41).
    for (let i = 0; i <= 40; i += 1) {
      await loop.tick();
      clock += 15_000;
    }

    assert.equal(artAttempts, 4, `${mode}: expected 4 backed-off attempts in 10m (not 41), got ${artAttempts}`);
    const failLogs = logs.filter((l) => l.type === "metric" && l.text.includes("one-chat-send-failed") && l.refs?.includes(jobArt.workId));
    assert.equal(failLogs.length, 4, `${mode}: expected bounded failure metric logs matching backed-off attempts`);

    // Destination isolation: gfx woke cleanly on schedule (0:00 and 5:00 rearm) despite art failing.
    const gfxSends = sent.filter((s) => s.id === "lead-gfx");
    assert.equal(gfxSends.length, 2, `${mode}: gfx must be isolated and wake cleanly`);
    assert.match(gfxSends[0].text, new RegExp(jobGfx.workId));

    // Once art recovers and its 8m backoff (from 7:00 -> 15:00) elapses, art wakes cleanly once.
    artFailing = false;
    clock = 1_700_000_000_000 + 15 * 60_000;
    const recovered = await loop.tick();
    assert.ok(recovered.some((r) => r.leadId === "lead-art" && r.workIds.includes(jobArt.workId)), `${mode}: art must recover after backoff`);
  }
});

test("M1 (rn-02dab92628f7): resumePilotLead failed/redirected sends use sendFailures backoff over 20 fake-clock ticks, preserve pending replies, and recover on success", async (t) => {
  for (const mode of ["throw-502", "delivered-false", "redirected"]) {
    const { homeDir, sent, logs, setAgents, makeLoop } = setup(t);
    const startClock = 1_700_000_000_000;
    let clock = startClock;

    const adoptedLead = mkLead("lead-1", { status: "idle", extraLabels: { "vs.handoff-from": "lead-0" } });
    await withReplyLane({ teamId: "site", laneId: "art", baseHome: homeDir }, async (lane) => {
      await lane.deliver({
        kind: "adopt",
        agent: adoptedLead,
        chips: `# Context chips (art)\n- pending block ${mode}`,
        text: "Adopted context.\n",
        send: async () => { throw new Error("interrupted before ack"); },
      }).catch(() => {});
    });

    const beforeReceipt = readReplyReceipt({ teamId: "site", laneId: "art", baseHome: homeDir });
    const beforeTarget = beforeReceipt?.targets?.find((x) => x.id === "lead-1");
    assert.ok(beforeTarget?.block?.includes(`pending block ${mode}`), `${mode}: pending reply block must exist before ticks`);

    setAgents([adoptedLead]);
    let failSend = true;
    let attempts = 0;

    const buildLoop = () =>
      makeLoop({
        now: () => clock,
        sendFailBaseMs: 60_000,
        sendFailMaxMs: 30 * 60_000,
        send: async (id, text, sendOpts) => {
          attempts += 1;
          if (failSend) {
            if (mode === "throw-502") throw new Error("runner 502");
            if (mode === "delivered-false") return { delivered: false };
            return { redirectedTo: "lead-2", delivered: true };
          }
          sent.push({ id, text, opts: sendOpts, at: clock });
          return { delivered: true };
        },
      });

    let loop = buildLoop();

    // 20 ticks at 15s intervals (0:00 through 4:45):
    // Backoff schedule 60s -> 120s -> 240s => attempts at 0:00 (tick 0), 1:00 (tick 4), 3:00 (tick 12) = 3 attempts (NOT 20).
    for (let i = 0; i < 20; i += 1) {
      assert.deepEqual(await loop.tick(), [], `${mode}: failed/redirected tick ${i} must not report restart-reply`);
      clock += 15_000;
    }

    assert.equal(attempts, 3, `${mode}: expected 3 backed-off attempts across 20 ticks (not 20), got ${attempts}`);
    assert.equal(sent.length, 0);

    // Pending reply block must still be preserved intact on disk.
    const duringReceipt = readReplyReceipt({ teamId: "site", laneId: "art", baseHome: homeDir });
    const duringTarget = duringReceipt?.targets?.find((x) => x.id === "lead-1");
    assert.equal(duringTarget?.block, beforeTarget.block, `${mode}: pending reply block must be preserved across backoff`);

    // Backoff state persisted in sendFailures survives restart (still backed off at +5:00 < +7:00).
    const persisted = JSON.parse(readFileSync(join(homeDir, "runner", "one-chat-continuity.json"), "utf8"));
    const failRec = persisted.sendFailures?.["restart-reply:site/art"];
    assert.equal(failRec?.count, 3, `${mode}: sendFailures must persist count=3`);
    assert.equal(failRec?.nextRetryAt, startClock + 420_000, `${mode}: nextRetryAt must be 3:00 + 4:00 = 7:00`);
    assert.equal(typeof failRec?.fingerprint, "string");

    const expectedReason = mode === "redirected" ? "redirected" : mode === "delivered-false" ? "not-delivered" : "send-error";
    const failMetrics = logs.filter((l) => l.type === "metric" && l.text.includes("one-chat-restart-reply-failed") && l.text.includes(`reason=${expectedReason}`));
    assert.equal(failMetrics.length, 3, `${mode}: expected 3 bounded failure metrics`);

    loop = buildLoop();
    assert.deepEqual(await loop.tick(), [], `${mode}: post-restart tick inside backoff must remain backed off`);
    assert.equal(attempts, 3, `${mode}: restart must not bypass backoff when nothing changed`);

    // Once backoff elapses (+7:00) and send succeeds, pending reply recovers cleanly and clears sendFailures.
    failSend = false;
    clock = startClock + 420_000;
    const recovered = await loop.tick();
    assert.equal(recovered.length, 1, `${mode}: must recover after backoff elapses`);
    assert.equal(recovered[0].action, "restart-reply");
    assert.equal(recovered[0].leadId, "lead-1");
    assert.equal(attempts, 4);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, new RegExp(`pending block ${mode}`));

    const afterReceipt = readReplyReceipt({ teamId: "site", laneId: "art", baseHome: homeDir });
    const afterTarget = afterReceipt?.targets?.find((x) => x.id === "lead-1");
    assert.equal(afterTarget?.block, undefined, `${mode}: pending reply block must be cleared after delivery`);

    const persistedAfter = JSON.parse(readFileSync(join(homeDir, "runner", "one-chat-continuity.json"), "utf8"));
    assert.equal(persistedAfter.sendFailures?.["restart-reply:site/art"], undefined, `${mode}: sendFailures must be cleared after recovery`);

    // Subsequent tick does not re-send.
    clock += 15_000;
    assert.deepEqual(await loop.tick(), []);
    assert.equal(attempts, 4);
  }
});

test("M1 (rn-02dab92628f7): resumePilotLead recovers immediately on genuine change (lead switch, updated pending reply, or status transition) without waiting for backoff", async (t) => {
  // Case 1: Redirected lead-1 is backed off -> live lead switches to successor lead-2 with pending block -> immediate recovery at +15s.
  {
    const { homeDir, sent, setAgents, makeLoop } = setup(t);
    let clock = 1_700_000_000_000;
    const lead1 = mkLead("lead-1", { status: "idle", extraLabels: { ord: "1", "vs.handoff-from": "lead-0" } });
    const lead2 = mkLead("lead-2", { status: "idle", extraLabels: { ord: "2", "vs.handoff-from": "lead-1" } });

    await withReplyLane({ teamId: "site", laneId: "art", baseHome: homeDir }, async (lane) => {
      await lane.deliver({
        kind: "adopt",
        agent: lead1,
        chips: "# Context chips (art)\n- lead1 block",
        text: "Adopted.\n",
        send: async () => { throw new Error("interrupted"); },
      }).catch(() => {});
      await lane.deliver({
        kind: "adopt",
        agent: lead2,
        chips: "# Context chips (art)\n- lead2 block",
        text: "Adopted.\n",
        send: async () => { throw new Error("interrupted"); },
      }).catch(() => {});
    });

    setAgents([lead1]);
    let lead1Attempts = 0;
    const loop = makeLoop({
      now: () => clock,
      sendFailBaseMs: 60_000,
      send: async (id, text, sendOpts) => {
        if (id === "lead-1") {
          lead1Attempts += 1;
          return { redirectedTo: "lead-2", delivered: true };
        }
        sent.push({ id, text, opts: sendOpts, at: clock });
        return { delivered: true };
      },
    });

    assert.deepEqual(await loop.tick(), []);
    assert.equal(lead1Attempts, 1);

    // Still on lead-1 at +15s: backed off.
    clock += 15_000;
    assert.deepEqual(await loop.tick(), []);
    assert.equal(lead1Attempts, 1);

    // Genuine change: lead-2 becomes the live lead at +30s (still inside 60s backoff) -> immediate recovery!
    setAgents([{ ...lead1, labels: { ...lead1.labels, role: "former-lead" } }, lead2]);
    clock += 15_000;
    const res = await loop.tick();
    assert.equal(res.length, 1);
    assert.equal(res[0].action, "restart-reply");
    assert.equal(res[0].leadId, "lead-2");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].id, "lead-2");
    assert.match(sent[0].text, /lead2 block/);
  }

  // Case 2: Pending reply block changes for same lead while backed off -> immediate recovery at +15s.
  {
    const { homeDir, sent, setAgents, makeLoop } = setup(t);
    let clock = 1_700_000_000_000;
    const lead1 = mkLead("lead-1", { status: "idle", extraLabels: { "vs.handoff-from": "lead-0" } });

    await withReplyLane({ teamId: "site", laneId: "art", baseHome: homeDir }, async (lane) => {
      await lane.deliver({
        kind: "adopt",
        agent: lead1,
        chips: "# Context chips (art)\n- block v1",
        text: "Adopted.\n",
        send: async () => { throw new Error("interrupted"); },
      }).catch(() => {});
    });

    setAgents([lead1]);
    let fail = true;
    const loop = makeLoop({
      now: () => clock,
      sendFailBaseMs: 60_000,
      send: async (id, text, sendOpts) => {
        if (fail) throw new Error("transient 502");
        sent.push({ id, text, opts: sendOpts, at: clock });
        return { delivered: true };
      },
    });

    assert.deepEqual(await loop.tick(), []);

    // New adoption with updated block content arrives while backed off.
    fail = false;
    const lead1Updated = mkLead("lead-1", { status: "idle", extraLabels: { "vs.handoff-from": "lead-0b" } });
    await withReplyLane({ teamId: "site", laneId: "art", baseHome: homeDir }, async (lane) => {
      await lane.deliver({
        kind: "adopt",
        agent: lead1Updated,
        chips: "# Context chips (art)\n- block v2",
        text: "Adopted v2.\n",
        send: async () => { throw new Error("interrupted"); },
      }).catch(() => {});
    });
    setAgents([lead1Updated]);

    clock += 15_000;
    const res = await loop.tick();
    assert.equal(res.length, 1);
    assert.equal(res[0].action, "restart-reply");
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /block v1|block v2/);
  }

  // Case 3: Lead transitions from closed+resumable to idle while backed off -> immediate recovery at +15s.
  {
    const { homeDir, sent, setAgents, makeLoop } = setup(t);
    let clock = 1_700_000_000_000;
    const closedLead = mkLead("lead-1", { status: "closed", resumable: true, extraLabels: { "vs.handoff-from": "lead-0" } });

    await withReplyLane({ teamId: "site", laneId: "art", baseHome: homeDir }, async (lane) => {
      await lane.deliver({
        kind: "adopt",
        agent: closedLead,
        chips: "# Context chips (art)\n- resumable block",
        text: "Adopted.\n",
        send: async () => { throw new Error("interrupted"); },
      }).catch(() => {});
    });

    setAgents([closedLead]);
    let fail = true;
    const loop = makeLoop({
      now: () => clock,
      sendFailBaseMs: 60_000,
      send: async (id, text, sendOpts) => {
        if (fail) throw new Error("closed runner unavailable");
        sent.push({ id, text, opts: sendOpts, at: clock });
        return { delivered: true };
      },
    });

    assert.deepEqual(await loop.tick(), []);

    // Lead comes back online as idle at +15s (well inside 60s backoff) -> immediate recovery!
    fail = false;
    setAgents([mkLead("lead-1", { status: "idle", extraLabels: { "vs.handoff-from": "lead-0" } })]);
    clock += 15_000;
    const res = await loop.tick();
    assert.equal(res.length, 1);
    assert.equal(res[0].action, "restart-reply");
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /resumable block/);
  }
});

test("M1 (rn-610e29c3485f): real owner Stop is durably respected by continuity across pending work, retries, and restarts; explicit resume, routine interrupt, and independent jobs preserved", async (t) => {
  // Protected label check: agents can never forge or clear vs.owner-stopped.
  assert.ok(protectedMetaIn({ labels: { [OWNER_STOPPED_LABEL]: "" } })?.some((k) => k.includes(OWNER_STOPPED_LABEL)));
  assert.ok(protectedMetaIn({ labels: { [OWNER_STOPPED_LABEL]: "2027-01-01T00:00:00.000Z" } })?.some((k) => k.includes(OWNER_STOPPED_LABEL)));

  const { rootDir, homeDir, opts, sent, setAgents, makeLoop } = setup(t, {
    lanes: [
      { id: "art", controller: "one-chat" },
      { id: "code", controller: "one-chat" },
    ],
  });
  let clock = 1_700_000_000_000;

  // Create active + queued work on BOTH lanes, plus a pending owner reply receipt on site/art.
  const artWork = await createWork({ project: "site", lane: "art", kind: "deliver", state: "active", nextAction: "finish art slice" }, opts);
  const artQueued = await createWork({ project: "site", lane: "art", kind: "deliver", state: "queued", nextAction: "queued art follow-on" }, opts);
  const codeWork = await createWork({ project: "site", lane: "code", kind: "explore", state: "active", nextAction: "finish code slice" }, opts);
  assert.equal(getWork(artWork.workId, opts).state, "active");
  assert.equal(getWork(artQueued.workId, opts).state, "queued");
  assert.equal(getWork(codeWork.workId, opts).state, "active");

  const leadArt = mkLead("lead-art", { lane: "art", status: "running", extraLabels: { "vs.handoff-from": "lead-art-0" } });
  const leadCode = mkLead("lead-code", { lane: "code", status: "idle" });
  const store = new Map([
    [leadArt.id, leadArt],
    [leadCode.id, leadCode],
  ]);

  await withReplyLane({ teamId: "site", laneId: "art", baseHome: homeDir }, async (lane) => {
    await lane.deliver({
      kind: "adopt",
      agent: leadArt,
      chips: "# Context chips (art)\n- pending restart reply",
      text: "Adopted.\n",
      send: async () => { throw new Error("interrupted"); },
    }).catch(() => {});
  });

  // Wire a realistic RunnerBackend for cancelAgent / sendAgentPrompt / refreshAgent.
  const backend = Object.create(RunnerBackend.prototype);
  backend.live = { known: store };
  backend.hooksState = { off: true };
  backend._rulesRefreshLocks = new Map();
  backend._rulesHashFallback = new Map();
  backend._rulesCompactInvalidatedSeq = new Map();
  backend.fetchAgent = async (id) => {
    const a = store.get(id);
    return a ? { agent: { ...a, labels: { ...a.labels } } } : null;
  };
  backend.updateLabelsIf = async (id, { labels, ifLabels }) => {
    const a = store.get(id);
    if (!a) return { applied: false };
    for (const [k, allowed] of Object.entries(ifLabels)) {
      if (!allowed.includes(String(a.labels[k] ?? "").trim())) return { applied: false };
    }
    a.labels = { ...a.labels, ...labels };
    return { applied: true };
  };
  backend.rc = {
    async request(method, path, body, headers) {
      const m = /^\/agents\/([^/]+)\/(cancel|input|resume)$/.exec(path);
      assert.ok(m, `unexpected runner path ${method} ${path}`);
      const [, rawId, action] = m;
      const id = decodeURIComponent(rawId);
      const a = store.get(id);
      if (action === "cancel") {
        if (headers?.caller?.kind === "agent") throw Object.assign(new Error("forbidden"), { status: 403 });
        if (a.status !== "running") throw new Error(`agent ${id} is not running`);
        a.status = "idle";
        return { ok: true };
      }
      if (action === "input") {
        if (body?.activeTurnBehavior === "interrupt" && a.status === "running") {
          // Routine interruption cancels active turn and immediately starts the new turn; never sets vs.owner-stopped.
          a.status = "running";
        }
        return { ok: true, delivered: true };
      }
      if (action === "resume") {
        a.status = "idle";
        return { ok: true };
      }
      throw new Error(`unhandled ${action}`);
    },
  };

  // 1) Owner clicks Stop on running lead-art -> stamps vs.owner-stopped and transitions to idle.
  await backend.cancelAgent(leadArt.id, { caller: { kind: "owner" } });
  assert.equal(leadArt.status, "idle");
  assert.equal(isOwnerStopped(leadArt), true, "owner Stop durably stamps vs.owner-stopped");

  // Repeated Stop on already-idle lead-art succeeds cleanly (does not throw 'is not running').
  await backend.cancelAgent(leadArt.id, { caller: { kind: "owner" } });
  assert.equal(isOwnerStopped(leadArt), true);

  // Sync roster snapshot and run multiple ticks across re-arm windows + simulated restart.
  const syncAgents = () => setAgents([...store.values()].map((a) => ({ ...a, labels: { ...a.labels } })));
  syncAgents();
  const loop1 = makeLoop({ now: () => clock, rearmBaseMs: 60_000, maxWakeAttempts: 2 });

  // First tick: independent lane lead-code wakes normally; stopped lead-art gets ZERO wakes / restart replies.
  const r1 = await loop1.tick();
  assert.equal(r1.length, 1);
  assert.equal(r1[0].leadId, leadCode.id);
  assert.equal(r1[0].action, "continue");
  assert.equal(sent.filter((s) => s.id === leadArt.id).length, 0, "stopped lead-art must not wake or receive restart-reply");

  // Advance across multiple retry windows -> lead-art still gets ZERO wakes and ZERO stall escalations.
  for (let i = 0; i < 6; i++) {
    clock += 120_000;
    const res = await loop1.tick();
    assert.equal(res.filter((r) => r.leadId === leadArt.id).length, 0, `tick ${i}: stopped lead-art stays quiet`);
  }

  // Simulate server / continuity restart (new loop instance, same state file & durable runner labels).
  const loop2 = makeLoop({ now: () => clock, rearmBaseMs: 60_000, maxWakeAttempts: 2 });
  clock += 300_000;
  const rRestart = await loop2.tick();
  assert.equal(rRestart.filter((r) => r.leadId === leadArt.id).length, 0, "stopped lead-art stays quiet after restart");
  assert.equal(sent.filter((s) => s.id === leadArt.id).length, 0);

  // 2) Non-owner agent send must NOT clear vs.owner-stopped.
  await backend.sendAgentPrompt(leadArt.id, "agent ping", { senderId: "rn-worker-1", owner: false });
  assert.equal(isOwnerStopped(leadArt), true, "agent send must not clear owner stop");

  // 3) Routine interruption (owner message with activeTurnBehavior='interrupt') on lead-code does NOT set vs.owner-stopped.
  leadCode.status = "running";
  await backend.sendAgentPrompt(leadCode.id, "pivot slightly", { owner: true, activeTurnBehavior: "interrupt" });
  assert.equal(isOwnerStopped(leadCode), false, "routine interruption must not mark owner-stopped");

  // 4) Mid-tick race: owner Stop lands after initial roster read, before final send -> freshAgent check aborts wake!
  leadCode.status = "idle";
  syncAgents();
  const raceLoop = makeLoop({
    now: () => clock + 600_000,
    rearmBaseMs: 60_000,
    freshAgent: async (id) => {
      if (id === leadCode.id) {
        return { ...leadCode, labels: { ...leadCode.labels, [OWNER_STOPPED_LABEL]: "2027-01-01T05:30:00.000Z" } };
      }
      return store.get(id);
    },
  });
  const sentBeforeRace = sent.length;
  const rRace = await raceLoop.tick();
  assert.equal(rRace.filter((r) => r.leadId === leadCode.id).length, 0, "mid-tick owner Stop aborts wake");
  assert.equal(sent.length, sentBeforeRace);

  // 5) Explicit owner resume via chat message clears vs.owner-stopped -> continuity resumes normally!
  await backend.sendAgentPrompt(leadArt.id, "resume and continue", { owner: true });
  assert.equal(isOwnerStopped(leadArt), false, "explicit owner chat clears vs.owner-stopped");
  syncAgents();
  clock += 15_000;
  const rResumed = await loop2.tick();
  assert.ok(rResumed.some((r) => r.leadId === leadArt.id), "lead-art resumes automatic continuity after explicit owner resume");

  // 6) Explicit owner resume via refreshAgent (Resume button) also clears vs.owner-stopped on closed+resumable lead.
  leadArt.status = "closed";
  leadArt.resumable = true;
  await backend.cancelAgent(leadArt.id, { caller: { kind: "owner" } });
  assert.equal(isOwnerStopped(leadArt), true);
  await backend.refreshAgent(leadArt.id, { owner: true });
  assert.equal(leadArt.status, "idle");
  assert.equal(isOwnerStopped(leadArt), false, "explicit owner refreshAgent clears vs.owner-stopped");

  // 7) CAS race protection: a newer Stop landing while owner send is in-flight is NOT clobbered.
  leadArt.labels[OWNER_STOPPED_LABEL] = "2027-01-01T05:00:00.000Z";
  const origRequest = backend.rc.request;
  backend.rc.request = async (method, path, body, headers) => {
    if (path.endsWith("/input")) {
      // Simulate owner clicking Stop again while input is in-flight.
      leadArt.labels[OWNER_STOPPED_LABEL] = "2027-01-01T05:01:00.000Z";
    }
    return origRequest(method, path, body, headers);
  };
  await backend.sendAgentPrompt(leadArt.id, "race msg", { owner: true });
  assert.equal(leadArt.labels[OWNER_STOPPED_LABEL], "2027-01-01T05:01:00.000Z", "newer concurrent Stop preserved by CAS");
});

test("H1 (rn-ba7654e527e1 / rn-4f75a697c5e4): changing nextAction or summary every tick via real checkpointWork cannot reset budget (3 wakes + 1 escalation); genuine durable progress resets and owner Stop stays honored", async (t) => {
  const TICK_MS = 15_000;

  for (const mode of ["nextAction", "summary", "both"]) {
    const { opts, sent, logs, setAgents, makeLoop } = setup(t, {
      lanes: [
        { id: "site", isHub: true, controller: "one-chat" },
        { id: "art", controller: "one-chat" },
      ],
    });
    let clock = 1_700_000_000_000;
    const job = await createWork(
      { ...scope, kind: "deliver", state: "active", nextAction: "wait on reviewer #0" },
      opts,
    );
    const hubLead = mkLead("lead-hub", { lane: "site", status: "idle" });
    const artLead = mkLead("lead-art", { lane: "art", status: "idle" });
    setAgents([hubLead, artLead]);

    let wakeNum = 0;
    const loop = makeLoop({
      now: () => clock,
      rearmBaseMs: 5 * 60_000,
      rearmMaxMs: 30 * 60_000,
      maxWakeAttempts: 3,
      send: async (id, text, sendOpts) => {
        sent.push({ id, text, opts: sendOpts, at: clock });
        if (id === "lead-art") {
          wakeNum += 1;
          await checkpointWork(
            job.workId,
            {
              summary: mode === "nextAction" ? "still waiting on reviewer" : `still waiting on reviewer (wake #${wakeNum})`,
              nextAction: mode === "summary" ? "wait on reviewer #0" : `wait on reviewer (wake #${wakeNum})`,
              actor: "lead-art",
            },
            opts,
          );
        }
        return { delivered: true };
      },
    });

    // First 40 ticks (10 min): churn nextAction/summary on EVERY tick as well as every wake.
    // Must stay bounded (2 wakes in 10m: t=0m and t=5m, never 40/40).
    for (let i = 0; i < 40; i += 1) {
      if (i > 0) {
        await checkpointWork(
          job.workId,
          {
            summary: mode === "nextAction" ? "still waiting on reviewer" : `still waiting on reviewer (tick #${i})`,
            nextAction: mode === "summary" ? "wait on reviewer #0" : `wait on reviewer (tick #${i})`,
            actor: "lead-art",
          },
          opts,
        );
      }
      await loop.tick();
      clock += TICK_MS;
    }
    assert.equal(
      sent.filter((s) => s.id === "lead-art").length,
      2,
      `${mode}: 10m churn must produce 2 wakes (0m, 5m), not 40/40`,
    );
    assert.equal(sent.filter((s) => s.id === "lead-hub").length, 0, `${mode}: should not escalate before 3rd wake + backoff`);

    // Continue fake clock through 2h (t=10m..120m): completes 3rd wake at 15m and single escalation at 35m.
    for (let i = 40; i <= 480; i += 1) {
      await loop.tick();
      clock += TICK_MS;
    }
    const artWakes = sent.filter((s) => s.id === "lead-art");
    const hubEscalations = sent.filter((s) => s.id === "lead-hub");
    assert.equal(artWakes.length, 3, `${mode}: stalled episode must stay at exactly 3 wakes`);
    assert.match(artWakes[1].text, /re-arm 2\/3/);
    assert.match(artWakes[2].text, /re-arm 3\/3/);
    assert.equal(hubEscalations.length, 1, `${mode}: stalled episode must produce exactly 1 escalation`);
    assert.equal(
      logs.filter((l) => l.type === "blocker" && l.text.includes("one-chat-stalled")).length,
      1,
      `${mode}: exactly 1 blocker log for stalled episode`,
    );

    // Genuine durable progress (new verificationSha) resets the budget immediately to attempt 1,
    // and then re-bounds cleanly to 3 wakes + 1 escalation if stalled again.
    await checkpointWork(
      job.workId,
      { summary: "landed verified fix", nextAction: "verify build", verificationSha: "abc123def456", actor: "lead-art" },
      opts,
    );
    const resetRes = await loop.tick();
    assert.equal(resetRes.length, 1, `${mode}: genuine verificationSha progress must wake immediately`);
    assert.equal(resetRes[0].action, "continue");
    assert.equal(resetRes[0].attempt, 1);

    // Owner Stop must still block wakes even when another genuine durable progress update lands.
    setAgents([
      hubLead,
      mkLead("lead-art", { lane: "art", status: "idle", extraLabels: { [OWNER_STOPPED_LABEL]: "2027-01-01T06:00:00.000Z" } }),
    ]);
    await checkpointWork(
      job.workId,
      { summary: "new playable build", lastPlayableRef: "build-v2", directionRef: "dir-v2", actor: "lead-art" },
      opts,
    );
    clock += TICK_MS;
    assert.deepEqual(await loop.tick(), [], `${mode}: owner Stop must block wake even after genuine progress`);
  }
});
