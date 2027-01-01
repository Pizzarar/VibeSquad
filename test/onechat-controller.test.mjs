import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OWNER_STOPPED_LABEL } from "../runner/runner.mjs";
import { resolveAgentIdentity } from "../server/identity.mjs";
import { getLocalToken } from "../server/auth.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { createIdleLaneKick, startIdleLaneKick } from "../server/idle-lane-kick.mjs";
import { startTokenWatcher } from "../server/token-watch.mjs";
import { addWatch, createWatchEngine, DIGEST_MERGE_MAX } from "../server/watch-sets.mjs";
import { laneControllerOf, patchTeamsRegistryAsync, teamsRevision, validateTeamsBody } from "../server/teams-file.mjs";
import { checkpointWork, createWork, getWork, holdHere, isWorkWakeBlocked, schedulerStatus } from "../server/studio-scheduler.mjs";

const scope = { project: "site", lane: "art" };
const lead = lane => ({ id: lane, status: "idle", labels: { team: "site", lane, role: "lead" } });

function setup(t) {
  const homeDir = mkdtempSync(join(tmpdir(), "controller-"));
  const oldHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = homeDir;
  t.after(() => { process.env.VIBESQUAD_HOME = oldHome; });
  const file = join(homeDir, "teams.json");
  const team = { id: "site", direction: { polishStopped: true }, lanes: [{ id: "art" }, { id: "web" }] };
  writeFileSync(file, JSON.stringify({ teams: [team, { id: "other", lanes: [{ id: "art" }] }] }));
  const opts = { homeDir, rootDir: homeDir, appendLog() {} };
  const patch = (controller, extra) => patchTeamsRegistryAsync({
    op: "setLaneController", teamId: "site", laneId: "art", controller, ...extra,
  }, homeDir);
  const flip = async controller => {
    const result = await patch(controller);
    assert.equal(result.status, 200);
    assert.equal(laneControllerOf("site", "art", result.body), controller);
    assert.deepEqual(result.body.teams[0].direction, team.direction);
    assert.deepEqual(result.body.teams[0].lanes[1], team.lanes[1]);
  };
  const agents = [lead("art")];
  const sent = [];
  const idle = overrides => createIdleLaneKick({
    rootDir: homeDir, baseHome: homeDir, idleMs: 0, listAgents: () => agents,
    openWork: () => ["build"], armedOwners: () => new Set(), openNeedsYou: () => false,
    send: (id, text) => sent.push({ id, text }), log() {}, ...overrides,
  });
  return { opts, agents, idle, sent, patch, flip, file, team };
}

test("lane controller accepts the enum or null to inherit, and checks the registry revision", async t => {
  const { opts, file, patch, flip, team } = setup(t);
  const revision = teamsRevision(file);
  assert.equal(laneControllerOf(scope.project, scope.lane, { teams: [team] }), "classic");
  assert.deepEqual(schedulerStatus({ ...opts, ...scope }), schedulerStatus({ ...opts, project: scope.project }));
  for (const controller of ["", "ONE-CHAT", "preview", false, {}, [], undefined]) {
    assert.equal((await patch(controller)).status, 400);
  }
  // W2-2: a team may carry a project default, but only the same enum.
  assert.doesNotThrow(() => validateTeamsBody([{ ...team, controller: "one-chat" }]));
  assert.throws(() => validateTeamsBody([{ ...team, controller: "ONE-CHAT" }]), /controller/);
  assert.throws(() => validateTeamsBody([{ ...team, direction: { controller: "one-chat" } }]), /direction/);
  assert.equal((await patch("one-chat", { laneId: "unknown" })).status, 404);
  assert.equal(teamsRevision(file), revision);
  await flip("one-chat");
  assert.equal((await patch("classic", { revision })).status, 409);
  assert.equal(schedulerStatus({ ...opts, ...scope }).classicDeskReadOnly, true);
  const inherited = await patch(null, { revision: teamsRevision(file) });
  assert.equal(inherited.status, 200);
  assert.equal(inherited.body.teams[0].lanes[0].controller, undefined);
  assert.equal(laneControllerOf(scope.project, scope.lane, inherited.body), "classic");
});

test("only explicit lead, digest and kick roles pause, with no effect on classic or on ordinary holds", async t => {
  const { opts, flip } = setup(t);
  const classic = schedulerStatus({ ...opts, ...scope });
  function checkRoles(paused) {
    assert.equal(isWorkWakeBlocked(scope, opts), false);
    for (const role of ["unknown", "worker", "brainstorm", ""]) {
      assert.equal(isWorkWakeBlocked({ ...scope, role }, opts), false, role);
    }
    for (const role of ["lead", "digest", "kick"]) {
      assert.equal(isWorkWakeBlocked({ ...scope, role }, opts), paused, role);
      assert.equal(isWorkWakeBlocked(scope, { ...opts, role }), paused, role);
    }
  }
  checkRoles(false);
  await flip("one-chat");
  checkRoles(true);
  await flip("classic");
  checkRoles(false);
  assert.deepEqual(schedulerStatus({ ...opts, ...scope }), classic);
  await flip("one-chat");
  await holdHere({ project: scope.project }, opts);
  assert.equal(isWorkWakeBlocked(scope, opts), true);
  await flip("classic");
  assert.equal(isWorkWakeBlocked(scope, opts), true);
});

test("token watch evaluates a one-chat pilot lead and running WF1 worker while digest is paused; project hold pauses all", async t => {
  const { opts, flip } = setup(t);
  const seen = [];
  const watcher = startTokenWatcher({
    rootDir: opts.rootDir, baseHome: opts.homeDir, runner: { subscribeEvents: () => () => {} },
    coordinator: { evaluateLead: a => seen.push(a.id) },
    workerGuard: { evaluateWorker: a => seen.push(a.id) },
  });
  t.after(watcher.stop);
  const evaluate = role => watcher.evaluate({ id: role, status: "running", labels: { team: "site", lane: "art", role } });
  await flip("one-chat");
  assert.equal((await evaluate("worker")).role, "worker");
  assert.equal((await evaluate("lead")).role, "lead");
  assert.equal((await evaluate("digest")).asleep, true);
  assert.deepEqual(seen, ["worker", "lead"]);
  await flip("classic");
  await evaluate("digest");
  assert.deepEqual(seen, ["worker", "lead", "digest"]);
  await flip("one-chat");
  await holdHere({ project: scope.project }, opts);
  for (const role of ["worker", "lead", "digest"]) assert.equal((await evaluate(role)).asleep, true);
});

test("a long watch ping in one-chat skips Flash digest spawn and delivers truncated raw fallback; project hold still holds unclaimed", async t => {
  const { opts, flip } = setup(t);
  const home = opts.homeDir;
  const items = Array.from({ length: 6 }, (_, i) => ({ kind: "agent", ref: "worker-" + i }));
  const now = Date.now();
  const { id } = addWatch({ owner: "lead", team: "site", lane: "art", items }, { home, now });
  let spawns = 0;
  const delivered = [];
  const engine = createWatchEngine({
    home, tmpdir: home, now: () => now + 2000,
    asleep: (project, lane, role) => isWorkWakeBlocked({ project, lane, role }, opts),
    spawnDigest: () => { spawns++; return true; },
    deliver: async (d) => {
      delivered.push(d);
      await engine.markAttempted([d.key], d.owner);
    },
  });
  await flip("one-chat");
  engine.start();
  for (const { ref } of items) {
    engine.onRunnerEvent({ kind: "status", agentId: ref, agent: { id: ref, status: "idle", labels: { role: "worker" } } });
    engine.onLogEntry("site", { ts: new Date(now + 1000).toISOString(), agent: ref, lane: "art",
      type: "done", text: ref + " PASS " + "detail ".repeat(45), refs: [] });
  }
  await engine.tick();
  assert.ok(engine.get(id).pings[0].text.length > DIGEST_MERGE_MAX);
  assert.equal(spawns, 0, "digest worker must not spawn in one-chat");
  assert.equal(delivered.length, 1, "truncated raw fallback must wake the one-chat lead");
  assert.match(delivered[0].text, /^Verdicts \(read in code/);
  assert.match(delivered[0].text, /\(\+\d+ chars, see vs log\)$/);
  assert.ok(engine.get(id).pings[0].attemptedAt);
  assert.ok(!engine.get(id).digestSpawnedAt);

  // Project hold still holds both digest spawn and raw fallback unclaimed.
  await holdHere({ project: scope.project }, opts);
  const items2 = Array.from({ length: 6 }, (_, i) => ({ kind: "agent", ref: "held-worker-" + i }));
  const { id: heldId } = addWatch({ owner: "lead", team: "site", lane: "art", items: items2 }, { home, now });
  for (const { ref } of items2) {
    engine.onRunnerEvent({ kind: "status", agentId: ref, agent: { id: ref, status: "idle", labels: { role: "worker" } } });
    engine.onLogEntry("site", { ts: new Date(now + 1000).toISOString(), agent: ref, lane: "art",
      type: "done", text: ref + " PASS " + "detail ".repeat(45), refs: [] });
  }
  await engine.tick();
  assert.ok(engine.get(heldId).pings[0].text.length > DIGEST_MERGE_MAX);
  assert.ok(!engine.get(heldId).pings[0].attemptedAt);
  assert.equal(spawns, 0);
  assert.equal(delivered.length, 1);
});

test("one-chat pauses lead and digest wakes only in its own lane, Reject resets the idle episode", async t => {
  const { opts, agents, idle, sent, flip } = setup(t);
  const kick = idle();
  await kick.tick();
  assert.deepEqual(sent.map(x => x.id), ["art"]);
  await flip("one-chat");
  agents.push(lead("web"));
  for (const role of ["lead", "digest", "kick"]) {
    assert.equal(isWorkWakeBlocked({ project: "SITE", lane: "Art", role }, opts), true);
  }
  assert.equal(isWorkWakeBlocked({ ...scope, role: "worker" }, opts), false);
  assert.equal(isWorkWakeBlocked({ ...scope, project: "other" }, opts), false);
  assert.equal(isWorkWakeBlocked({ project: "site" }, opts), false);
  await kick.tick();
  assert.deepEqual(sent.map(x => x.id), ["art", "web"]);
  await flip("classic");
  assert.equal(isWorkWakeBlocked(scope, opts), false);
  await kick.tick();
  assert.deepEqual(sent.map(x => x.id), ["art", "web", "art"]);
});

test("a switch during the final agent lookup stops an in-flight kick", async t => {
  const { idle, sent, flip } = setup(t);
  await idle({ freshAgent: async () => { await flip("one-chat"); return lead("art"); } }).tick();
  assert.deepEqual(sent, []);
});

test("a one-chat hub cannot receive a sibling escalation, which remains pending until Reject", async t => {
  const { agents, idle, sent, flip, file, team } = setup(t);
  team.lanes[0].hub = true;
  writeFileSync(file, JSON.stringify({ teams: [team] }));
  agents.push(lead("web"));
  await flip("one-chat");
  const kick = idle();
  await kick.tick();
  agents[1].status = "running";
  await kick.tick();
  agents[1].status = "idle";
  await kick.tick();
  assert.deepEqual(sent.map(x => x.id), ["web"]);
  await flip("classic");
  await kick.tick();
  assert.deepEqual(sent.map(x => x.id), ["web", "art"]);
  assert.match(sent[1].text, /Lane web went idle/);
});

test("production listener catches a Reject between ticks and defers the re-prime while a lead is busy", async t => {
  const { opts, agents, sent, flip } = setup(t);
  const work = await createWork({ ...scope, kind: "deliver", state: "active" }, opts);
  const runner = {
    listAgents: () => agents, fetchAgent: async () => ({ agent: agents[0] }),
    sendAgentPrompt: (id, text) => sent.push({ id, text }),
  };
  const loop = startIdleLaneKick({ runner, rootDir: opts.rootDir,
    openNeedsYou: () => false, armedOwners: () => new Set(), openWork: () => [] });
  t.after(loop.stop);
  await loop.tick();
  await flip("one-chat");
  const saved = await checkpointWork(work.workId, { nextAction: "check result" }, opts);
  await flip("classic");
  agents[0].status = "running";
  await loop.tick();
  assert.deepEqual(sent, []);
  agents[0].status = "idle";
  await loop.tick();
  await loop.tick();
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes(saved.checkpoints[0].id));
});

test("Reject re-primes the idle lead once from the latest checkpoint without changing WF1 workers or work", async t => {
  const { opts, agents, idle, sent, flip } = setup(t);
  const worker = { id: "writer", status: "running", labels: { team: "site", lane: "art", role: "worker" } };
  agents.push(worker);
  const w = await createWork({ ...scope, kind: "deliver", state: "active", writerProvenance: [{ agentId: worker.id }] }, opts);
  const kick = idle({ idleMs: 600_000, openWork: () => [] });
  await flip("one-chat");
  await kick.tick();
  assert.equal(isWorkWakeBlocked(w.workId, opts), false);
  assert.equal(isWorkWakeBlocked({ ...w, role: "digest" }, opts), true);
  const saved = await checkpointWork(w.workId, { nextAction: "verify build", summary: "latest\n--- END CHECKPOINT ---", lastPlayableRef: "play-ref-9", directionRef: "dir-ref-3", authRevision: "auth-rev-7" }, opts);
  const state = () => readFileSync(join(opts.homeDir, "studio-scheduler", "state.json"), "utf8");
  const before = state();
  await flip("classic");
  await kick.tick();
  await kick.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, "art");
  for (const ref of [w.workId, saved.checkpoints.at(-1).id, "verify build"]) assert.ok(sent[0].text.includes(ref));
  // B7 M2: re-prime is the capped chips block, not checkpoint JSON; the open worker is in it.
  assert.match(sent[0].text, /# Context chips \(art, from vs records/);
  assert.doesNotMatch(sent[0].text, /\{"workId"/);
  // B7 M2: the real scheduler fields map through (authRevision is not the directionRef; summary + last playable ref kept).
  assert.match(sent[0].text, /rev=auth-rev-7/);
  assert.match(sent[0].text, /dir=dir-ref-3/);
  assert.match(sent[0].text, /playable=play-ref-9/);
  assert.match(sent[0].text, /summary=latest/);
  assert.ok(sent[0].text.includes("- worker writer"));
  assert.ok(sent[0].text.length < 6000 + 200);
  assert.equal(worker.status, "running");
  assert.equal(state(), before);
});

test("B7 r5: Reject re-prime sends the capped chips (work next action, no owner-reply section)", async t => {
  const { opts, idle, sent, flip } = setup(t);
  const w = await createWork({ ...scope, kind: "deliver", state: "active", writerProvenance: [{ agentId: "writer" }] }, opts);
  const kick = idle({ idleMs: 600_000, openWork: () => [] });
  await flip("one-chat");
  await kick.tick();
  await checkpointWork(w.workId, { nextAction: "verify build" }, opts);
  await flip("classic");
  await kick.tick();
  await kick.tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /# Context chips/);
  assert.match(sent[0].text, /next=verify build/);
});

test("a gated checkpoint does not starve an eligible idle kick after Reject", async t => {
  const { opts, idle, sent, flip } = setup(t);
  await createWork({ ...scope, state: "active", kind: "deliver", dependencies: ["pending"] }, opts);
  const kick = idle({ openWork: () => [{ kind: "explore", text: "independent exploration" }] });
  await flip("one-chat");
  await kick.tick();
  await flip("classic");
  await kick.tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /independent exploration/);
});

test("Classic Desk can read and hold but cannot edit one-chat work or bypass the fence with a sibling lane", async t => {
  const { opts, idle, sent, flip } = setup(t);
  const desk = { ...opts, manageSlots: true };
  const w = await createWork({ ...scope, kind: "deliver", state: "active" }, opts);
  await flip("one-chat");
  const kick = idle();
  await kick.tick();
  await assert.rejects(checkpointWork(w.workId, { lane: "web", summary: "edit" }, desk), { status: 409 });
  await assert.rejects(createWork({ ...scope, kind: "deliver" }, desk), { status: 409 });
  assert.deepEqual(getWork(w.workId, desk), w);
  await holdHere({ workId: w.workId }, desk);
  await flip("classic");
  await kick.tick();
  assert.equal(getWork(w.workId, opts).state, "held");
  assert.deepEqual(sent, []);
});

test("owner API switches one lane immediately and keeps the sibling writable", async t => {
  const { opts } = setup(t);
  const api = createVibesquadMiddleware(opts.rootDir, { ...opts, backend: { listAgents: async () => [] } });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const headers = { "x-vibesquad-token": getLocalToken(), "content-type": "application/json" };
  const scheduler = "/__vibesquad/scheduler";
  const set = controller => fetch(base + "/api/teams", { method: "PATCH", headers,
    body: JSON.stringify({ op: "setLaneController", teamId: "site", laneId: "art", controller }) });
  const create = lane => fetch(base + scheduler + "/work", { method: "POST", headers,
    body: JSON.stringify({ project: "site", lane, kind: "deliver" }) });
  assert.equal((await set("one-chat")).status, 200);
  const status = await fetch(base + scheduler + "/status?project=site&lane=art", { headers });
  assert.equal((await status.json()).classicDeskReadOnly, true);
  assert.equal((await create("art")).status, 409);
  assert.equal((await create("web")).status, 200);
  assert.equal((await set("classic")).status, 200);
  assert.equal((await create("art")).status, 200);
  // idea-3408 r1 L1: open/close (create/reopen/retire lane rows) are server-only; the owner PATCH refuses them.
  for (const flag of [{ open: true, controller: "one-chat", laneId: "newlane" }, { close: true, controller: null, removed: true, laneId: "art" }]) {
    const r = await fetch(base + "/api/teams", { method: "PATCH", headers,
      body: JSON.stringify({ op: "setLaneController", teamId: "site", ...flag }) });
    assert.equal(r.status, 400, JSON.stringify(flag));
    assert.match((await r.json()).error, /server-only/);
  }
  const lanes = JSON.parse(readFileSync(join(opts.homeDir, "teams.json"), "utf8")).teams.find(x => x.id === "site").lanes;
  assert.equal(lanes.some(l => l.id === "newlane"), false, "no lane row added");
  assert.equal(lanes.find(l => l.id === "art").state, undefined, "no lane retired");
});

test("B7 M2: Reject re-prime stays capped with many workers", async t => {
  const { opts, agents, idle, sent, flip } = setup(t);
  for (let i = 0; i < 40; i++) agents.push({ id: `w${String(i).padStart(2, "0")}`, status: "running", title: "t".repeat(300), labels: { team: "site", lane: "art", role: "worker" } });
  const w = await createWork({ ...scope, kind: "deliver", state: "active", writerProvenance: [{ agentId: "w00" }] }, opts);
  const kick = idle({ idleMs: 600_000, openWork: () => [] });
  await flip("one-chat");
  await kick.tick();
  await checkpointWork(w.workId, { nextAction: "go", summary: "s" }, opts);
  await flip("classic");
  await kick.tick();
  await kick.tick();
  assert.equal(sent.length, 1);
  assert.ok((sent[0].text.match(/^- worker /gm) ?? []).length <= 12);
  assert.ok(sent[0].text.length < 6000 + 200);
});

test("rn-3c908ff170b7 H1: zero-lane One Chat team-only lead stays paused while genuine Classic and overrides keep kicking", async t => {
  const homeDir = mkdtempSync(join(tmpdir(), "zero-lane-kick-"));
  const oldHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = homeDir;
  t.after(() => { process.env.VIBESQUAD_HOME = oldHome; });
  const teams = [
    { id: "solo", controller: "one-chat", lanes: [] },
    { id: "hybrid", controller: "one-chat", lanes: [{ id: "art", controller: "classic" }, { id: "web" }] },
    { id: "classic-team", lanes: [{ id: "main" }] },
  ];
  writeFileSync(join(homeDir, "teams.json"), JSON.stringify({ teams }));

  const soloLead = { id: "solo-lead", status: "idle", labels: { team: "solo", role: "lead" } };
  const resolved = resolveAgentIdentity(soloLead, { teams });
  assert.equal(resolved.isOrphan, false);
  assert.equal(resolved.teamId, "solo");
  assert.equal(resolved.laneId, "solo");

  const hybridClassic = { id: "hybrid-art", status: "idle", labels: { team: "hybrid", lane: "art", role: "lead" } };
  const hybridOneChat = { id: "hybrid-web", status: "idle", labels: { team: "hybrid", lane: "web", role: "lead" } };
  const classicLead = { id: "classic-main", status: "idle", labels: { team: "classic-team", lane: "main", role: "lead" } };
  const agents = [soloLead, hybridClassic, hybridOneChat, classicLead];
  const sent = [];
  let nowMs = 1_000_000;
  const kick = createIdleLaneKick({
    rootDir: homeDir,
    baseHome: homeDir,
    now: () => nowMs,
    idleMs: 0,
    listAgents: () => agents,
    openWork: (teamId) => teamId === "solo"
      ? [{ text: "u1: ship solo", unit: { id: "u1", status: "todo", goal: "ship solo" } }, { text: "solo card" }]
      : [{ text: "open card" }],
    armedOwners: () => new Set(),
    openNeedsYou: () => false,
    send: (id, text) => { sent.push({ id, text }); return { delivered: true }; },
    log() {},
  });

  await kick.tick();
  assert.deepEqual(sent.map((x) => x.id), ["hybrid-art", "classic-main"]);

  // Second idle episode for solo-lead must still never kick or escalate.
  soloLead.status = "running";
  await kick.tick();
  soloLead.status = "idle";
  nowMs += 60_000;
  await kick.tick();
  assert.deepEqual(sent.map((x) => x.id), ["hybrid-art", "classic-main"]);
});

test("rn-3c908ff170b7 H1: Classic resume recheck stops reprime when project flips to zero-lane One Chat during freshAgent", async t => {
  const homeDir = mkdtempSync(join(tmpdir(), "zero-lane-resume-"));
  const oldHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = homeDir;
  t.after(() => { process.env.VIBESQUAD_HOME = oldHome; });
  const file = join(homeDir, "teams.json");
  const writeTeams = (teams) => writeFileSync(file, JSON.stringify({ teams }));
  writeTeams([{ id: "solo", controller: "one-chat", lanes: [{ id: "solo" }] }]);

  const opts = { homeDir, rootDir: homeDir, appendLog() {} };
  const w = await createWork({ project: "solo", lane: "solo", kind: "deliver", state: "active" }, opts);
  await checkpointWork(w.workId, { nextAction: "continue work" }, opts);

  const soloLead = { id: "solo-lead", status: "idle", labels: { team: "solo", lane: "solo", role: "lead" } };
  const sent = [];
  let flipToZeroLane = false;
  const kick = createIdleLaneKick({
    rootDir: homeDir,
    baseHome: homeDir,
    idleMs: 600_000,
    listAgents: () => [soloLead],
    freshAgent: async () => {
      if (flipToZeroLane) {
        writeTeams([{ id: "solo", controller: "one-chat", lanes: [] }]);
      }
      return soloLead;
    },
    openWork: () => [{ text: "fallback card" }],
    armedOwners: () => new Set(),
    openNeedsYou: () => false,
    send: (id, text) => { sent.push({ id, text }); return { delivered: true }; },
    log() {},
  });

  // Pause while One Chat so resumeClassic is armed.
  await kick.tick();
  assert.deepEqual(sent, []);

  // Flip to Classic with a registered lane, then flip to zero-lane One Chat during async freshAgent.
  writeTeams([{ id: "solo", controller: "classic", lanes: [{ id: "solo" }] }]);
  flipToZeroLane = true;
  const blocked = await kick.tick();
  assert.deepEqual(blocked, []);
  assert.deepEqual(sent, []);

  // Restore genuine Classic and verify resume reprime succeeds once.
  flipToZeroLane = false;
  writeTeams([{ id: "solo", controller: "classic", lanes: [{ id: "solo" }] }]);
  const resumed = await kick.tick();
  assert.deepEqual(resumed, [{ lane: "solo", action: "reprime" }]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Classic control restored/);
});

test("rn-3c908ff170b7 H1: durable owner Stop blocks sync and async kicks, unit nudges, and resume reprimes", async t => {
  const { opts, agents, idle, sent, flip } = setup(t);
  const stopStamp = "2027-01-01T06:00:00.000Z";

  // 1. Sync owner-stopped lead gets no card kick.
  agents[0].labels[OWNER_STOPPED_LABEL] = stopStamp;
  const kick = idle();
  await kick.tick();
  assert.deepEqual(sent, []);

  // 2. Async owner-stopped during freshAgent blocks card kick.
  delete agents[0].labels[OWNER_STOPPED_LABEL];
  let asyncStop = true;
  const asyncKick = idle({
    freshAgent: async (id) => asyncStop
      ? { ...agents[0], id, labels: { ...agents[0].labels, [OWNER_STOPPED_LABEL]: stopStamp } }
      : agents[0],
  });
  await asyncKick.tick();
  assert.deepEqual(sent, []);

  // 3. Async owner-stopped during freshAgent blocks unit nudge.
  const unitKick = idle({
    openWork: () => [{ text: "u1: ship", unit: { id: "u1", status: "todo", goal: "ship" } }],
    freshAgent: async (id) => ({ ...agents[0], id, labels: { ...agents[0].labels, [OWNER_STOPPED_LABEL]: stopStamp } }),
  });
  const unitBlocked = await unitKick.tick();
  assert.deepEqual(unitBlocked, []);
  assert.deepEqual(sent, []);

  // 4. Async owner-stopped during freshAgent blocks Classic resume reprime without falling through to kick.
  const w = await createWork({ ...scope, kind: "deliver", state: "active" }, opts);
  await checkpointWork(w.workId, { nextAction: "resume check" }, opts);
  await flip("one-chat");
  await asyncKick.tick();
  await flip("classic");
  const resumeBlocked = await asyncKick.tick();
  assert.deepEqual(resumeBlocked, []);
  assert.deepEqual(sent, []);

  // Once owner Stop is cleared, resume reprime fires once.
  asyncStop = false;
  const resumed = await asyncKick.tick();
  assert.deepEqual(resumed, [{ lane: "art", action: "reprime" }]);
  assert.equal(sent.length, 1);
});

test("rn-3c908ff170b7 H1: durable owner Stop on Overlord defers escalation across async recheck without duplicate", async t => {
  const { opts, file, team } = setup(t);
  const stopStamp = "2027-01-01T06:00:00.000Z";
  team.lanes[0].hub = true;
  writeFileSync(file, JSON.stringify({ teams: [team] }));
  const webLead = lead("web");
  const escAgents = [lead("art"), webLead];
  const escSent = [];
  let hubStopped = true;
  const escKick = createIdleLaneKick({
    rootDir: opts.rootDir,
    baseHome: opts.homeDir,
    idleMs: 0,
    listAgents: () => escAgents,
    freshAgent: async (id) => {
      const found = escAgents.find((a) => a.id === id);
      if (id === "art" && hubStopped) {
        return { ...found, labels: { ...found.labels, [OWNER_STOPPED_LABEL]: stopStamp } };
      }
      return found;
    },
    openWork: () => ["build"],
    armedOwners: () => new Set(),
    openNeedsYou: () => false,
    send: (id, text) => { escSent.push({ id, text }); return { delivered: true }; },
    log() {},
  });
  await escKick.tick();
  assert.deepEqual(escSent.map((x) => x.id), ["web"]);
  webLead.status = "running";
  await escKick.tick();
  webLead.status = "idle";
  await escKick.tick();
  assert.deepEqual(escSent.map((x) => x.id), ["web"], "owner-stopped Overlord must not receive escalation");
  hubStopped = false;
  await escKick.tick();
  assert.deepEqual(escSent.map((x) => x.id), ["web", "art"]);
  assert.match(escSent[1].text, /Lane web went idle/);
  // Subsequent tick must not duplicate the escalation.
  await escKick.tick();
  assert.equal(escSent.length, 2);
});
