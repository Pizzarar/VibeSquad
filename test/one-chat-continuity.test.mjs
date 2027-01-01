import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildContextChips } from "../server/context-chips.mjs";
import { createLeadHandoffCoordinator, pilotLaneChipsFor, pilotWork } from "../server/lead-handoff.mjs";
import { createOneChatContinuity, findUnattendedActiveWork } from "../server/one-chat-continuity.mjs";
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
