import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendVsLogEntry } from "../server/brainstorm.mjs";
import { buildContextChips } from "../server/context-chips.mjs";
import { CAPPED_HANDOFF_LABEL, createLeadHandoffCoordinator, pilotLaneChipsFor, pilotWork } from "../server/lead-handoff.mjs";
import { createOneChatContinuity, findUnattendedActiveWork, selectLiveLead } from "../server/one-chat-continuity.mjs";
import { withReplyLane } from "../server/owner-replies.mjs";
import {
  allocateSlots,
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

function mkLead(id, { status = "idle", resumable, lane = "art", team = "site", extraLabels = {}, ...rest } = {}) {
  return {
    id,
    title: `★ Art1`,
    status,
    ...(resumable !== undefined ? { resumable } : {}),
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

test("M3 (P1): bounded rearm with exponential backoff after no-progress idle and single visible escalation (no endless wakes)", async (t) => {
  const { opts, sent, logs, setAgents, makeLoop } = setup(t);
  let clock = 1_700_000_000_000;
  const escalations = [];

  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "stalled job" }, opts);
  setAgents([mkLead("lead-1", { status: "idle" })]);

  const loop = makeLoop({
    now: () => clock,
    rearmBaseMs: 5 * 60_000,
    rearmMaxMs: 30 * 60_000,
    maxWakeAttempts: 3,
    onEscalate: (info) => escalations.push(info),
  });

  // Attempt 1 (initial wake).
  const r1 = await loop.tick();
  assert.equal(r1.length, 1);
  assert.equal(r1[0].action, "continue");
  assert.equal(r1[0].attempt, 1);
  assert.equal(sent.length, 1);

  // Lead turns busy then idle again without changing jobA -> before 5m backoff, no wake.
  setAgents([mkLead("lead-1", { status: "running" })]);
  assert.deepEqual(await loop.tick(), []);
  setAgents([mkLead("lead-1", { status: "idle" })]);
  clock += 4 * 60_000;
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 1);

  // At +5m: attempt 2 (rearm 1).
  clock += 1 * 60_000;
  const r2 = await loop.tick();
  assert.equal(r2.length, 1);
  assert.equal(r2[0].action, "rearm");
  assert.equal(r2[0].attempt, 2);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /re-arm 2\/3/);

  // Backoff doubles to 10m -> at +9m, no wake; at +10m, attempt 3 (rearm 2).
  clock += 9 * 60_000;
  assert.deepEqual(await loop.tick(), []);
  clock += 1 * 60_000;
  const r3 = await loop.tick();
  assert.equal(r3.length, 1);
  assert.equal(r3[0].action, "rearm");
  assert.equal(r3[0].attempt, 3);
  assert.equal(sent.length, 3);

  // After maxWakeAttempts (3), backoff doubles to 20m -> emits visible escalation ONCE, no 4th wake.
  clock += 20 * 60_000;
  const r4 = await loop.tick();
  assert.equal(r4.length, 1);
  assert.equal(r4[0].action, "escalate");
  assert.equal(r4[0].attempts, 3);
  assert.deepEqual(r4[0].workIds, [jobA.workId]);
  assert.equal(sent.length, 3, "escalation must not send an endless wake");
  assert.equal(escalations.length, 1);
  assert.ok(logs.some((l) => l.type === "blocker" && l.text.includes("one-chat-stalled")));

  // 6 hours later: still 0 additional wakes and 0 duplicate escalations.
  clock += 6 * 60 * 60_000;
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 3);
  assert.equal(escalations.length, 1);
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

test("H1 (rn-8174ce595372): tagged idle finished worker cannot hide job forever (bounded grace, backoff rearm, single escalation over 10h fake clock, no live duplication, preserves holds)", async (t) => {
  const { opts, sent, logs, setAgents, makeLoop } = setup(t);
  let clock = 1_700_000_000_000;
  const escalations = [];

  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "job A" }, opts);
  const lead = mkLead("lead-1");
  const loop = makeLoop({
    now: () => clock,
    rearmBaseMs: 5 * 60_000,
    rearmMaxMs: 30 * 60_000,
    maxWakeAttempts: 3,
    workerIdleGraceMs: 2 * 60_000,
    onEscalate: (info) => escalations.push(info),
  });

  // 1) Actively running/working/waiting/compacting tagged worker covers its job (never duplicates live work).
  for (const status of ["running", "working", "waiting", "compacting"]) {
    setAgents([lead, mkWorker(`w-${status}`, { status, workId: jobA.workId })]);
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
  setAgents([lead, idleWorker]);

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
  assert.equal(sent.length, 1);

  // Backoff 5m -> attempt 2 (rearm 2/3).
  clock += 5 * 60_000;
  const r2 = await loop.tick();
  assert.equal(r2.length, 1);
  assert.equal(r2[0].action, "rearm");
  assert.equal(r2[0].attempt, 2);
  assert.equal(sent.length, 2);

  // Backoff 10m -> attempt 3 (rearm 3/3).
  clock += 10 * 60_000;
  const r3 = await loop.tick();
  assert.equal(r3.length, 1);
  assert.equal(r3[0].action, "rearm");
  assert.equal(r3[0].attempt, 3);
  assert.equal(sent.length, 3);

  // Backoff 20m -> single visible escalation, no 4th wake.
  clock += 20 * 60_000;
  const r4 = await loop.tick();
  assert.equal(r4.length, 1);
  assert.equal(r4[0].action, "escalate");
  assert.equal(r4[0].attempts, 3);
  assert.deepEqual(r4[0].workIds, [jobA.workId]);
  assert.equal(sent.length, 3);
  assert.equal(escalations.length, 1);
  assert.ok(logs.some((l) => l.type === "blocker" && l.text.includes("one-chat-stalled")));

  // Advance 10h fake clock in 30m steps -> 0 extra wakes and 0 duplicate escalations.
  for (let i = 0; i < 20; i += 1) {
    clock += 30 * 60_000;
    assert.deepEqual(await loop.tick(), [], `no extra wake/escalation during 10h window (step ${i + 1})`);
  }
  assert.equal(sent.length, 3);
  assert.equal(escalations.length, 1);

  // 3) Project hold is NEVER overridden even when tagged worker has been idle past grace.
  const jobHeld = await createWork({ ...scope, kind: "explore", state: "active", nextAction: "held job" }, opts);
  await holdHere({ project: "site" }, opts);
  const oldIdleWorker = { ...mkWorker("w-old-idle", { status: "idle", workId: jobHeld.workId }), lastProgressAt: new Date(clock - 10 * 60_000).toISOString() };
  setAgents([lead, oldIdleWorker]);
  const holdLoop = makeLoop({ now: () => clock, stateFile: null });
  assert.deepEqual(await holdLoop.tick(), [], "project hold must never be overridden by idle worker expiry");
  assert.equal(sent.length, 3);
  await unhold({ project: "site" }, opts);

  // 4) If tagged worker resumes running, live work is never duplicated.
  setAgents([lead, mkWorker("w-old-idle", { status: "running", workId: jobHeld.workId }), mkWorker("w-idle-a", { status: "running", workId: jobA.workId })]);
  assert.deepEqual(await holdLoop.tick(), [], "resumed running workers must never be duplicated");
  assert.equal(sent.length, 3);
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

test("L1 (rn-8174ce595372): failed send for first destination is isolated so second destination still wakes cleanly without duplicate", async (t) => {
  const { opts, sent, setAgents, makeLoop } = setup(t, {
    lanes: [
      { id: "art", controller: "one-chat" },
      { id: "ops", controller: "one-chat" },
    ],
  });

  const jobArt = await createWork({ project: "site", lane: "art", kind: "deliver", state: "active", nextAction: "art task" }, opts);
  const jobOps = await createWork({ project: "site", lane: "ops", kind: "explore", state: "active", nextAction: "ops task" }, opts);
  const leadArt = mkLead("lead-art", { lane: "art" });
  const leadOps = mkLead("lead-ops", { lane: "ops" });
  setAgents([leadArt, leadOps]);

  let failFirst = true;
  const loop = makeLoop({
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

  // Tick 2: transport recovers -> lead-art wakes cleanly, lead-ops is NOT duplicated.
  failFirst = false;
  const r2 = await loop.tick();
  assert.equal(r2.length, 1);
  assert.equal(r2[0].leadId, "lead-art");
  assert.deepEqual(r2[0].workIds, [jobArt.workId]);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].id, "lead-art");
});

test("L2 (rn-8174ce595372): empty boot roster after restart cannot wipe durable retry/escalation history", async (t) => {
  const { homeDir, opts, sent, setAgents, makeLoop } = setup(t);
  let clock = 1_700_000_000_000;
  const jobA = await createWork({ ...scope, kind: "deliver", state: "active", nextAction: "durable job" }, opts);
  const lead = mkLead("lead-1");
  setAgents([lead]);

  const loop1 = makeLoop({
    now: () => clock,
    rearmBaseMs: 5 * 60_000,
    rearmMaxMs: 30 * 60_000,
    maxWakeAttempts: 2,
  });

  // Reach attempt 2 and escalation before restart.
  assert.equal((await loop1.tick())[0].attempt, 1);
  clock += 5 * 60_000;
  assert.equal((await loop1.tick())[0].attempt, 2);
  clock += 10 * 60_000;
  assert.equal((await loop1.tick())[0].action, "escalate");
  assert.equal(sent.length, 2);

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

  // Durable state file MUST still preserve site/art retry/escalation record.
  const persisted = JSON.parse(readFileSync(join(homeDir, "runner", "one-chat-continuity.json"), "utf8"));
  assert.ok(persisted.notified["site/art"], "empty boot roster must not wipe durable retry history");
  assert.ok(persisted.notified["site/art"].escalatedAt != null, "escalatedAt must survive empty boot roster");

  // Roster populates after boot -> must NOT re-wake or duplicate escalation.
  clock += 15_000;
  setAgents([lead]);
  assert.deepEqual(await loop2.tick(), [], "populated roster after empty boot must preserve escalation and not re-wake");
  assert.equal(sent.length, 2);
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
