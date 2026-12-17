import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getLocalToken } from "../server/auth.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { createIdleLaneKick, startIdleLaneKick } from "../server/idle-lane-kick.mjs";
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

test("controller is a lane-only enum, revision checked and classic by default", async t => {
  const { opts, file, patch, flip, team } = setup(t);
  const revision = teamsRevision(file);
  assert.equal(schedulerStatus({ ...opts, ...scope }).controller, "classic");
  for (const controller of ["", "ONE-CHAT", "preview", null, false, {}, [], undefined]) {
    assert.equal((await patch(controller)).status, 400);
  }
  assert.throws(() => validateTeamsBody([{ ...team, controller: "one-chat" }]), /controller/);
  assert.throws(() => validateTeamsBody([{ ...team, direction: { controller: "one-chat" } }]), /direction/);
  assert.equal((await patch("one-chat", { laneId: "unknown" })).status, 404);
  assert.equal(teamsRevision(file), revision);
  await flip("one-chat");
  assert.equal((await patch("classic", { revision })).status, 409);
  assert.equal(schedulerStatus({ ...opts, ...scope }).classicDeskReadOnly, true);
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
  const saved = await checkpointWork(w.workId, { nextAction: "verify build", summary: "latest" }, opts);
  const state = () => readFileSync(join(opts.homeDir, "studio-scheduler", "state.json"), "utf8");
  const before = state();
  await flip("classic");
  await kick.tick();
  await kick.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, "art");
  for (const ref of [w.workId, saved.checkpoints.at(-1).id, "verify build"]) assert.ok(sent[0].text.includes(ref));
  assert.equal(worker.status, "running");
  assert.equal(state(), before);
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
});
