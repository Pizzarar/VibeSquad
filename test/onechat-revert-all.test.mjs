// One Chat W2-1 (docs/PLAN_ONE_CHAT_W2.md): revertAllControllers puts every one-chat lane of a team back to classic in
// one registry write, re-primes each idle lead once from its latest checkpoint, and loses no work.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs, { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getLocalToken } from "../server/auth.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { createIdleLaneKick, startIdleLaneKick } from "../server/idle-lane-kick.mjs";
import { laneControllerOf, onClassicRestored, patchTeamsRegistryAsync, teamsRevision, validateTeamsBody } from "../server/teams-file.mjs";
import { checkpointWork, createWork, getWork } from "../server/studio-scheduler.mjs";
import { commandController, KNOWN_VERBS, parseArgs } from "../cli/vs.mjs";

const lead = lane => ({ id: lane, status: "idle", labels: { team: "site", lane, role: "lead" } });
const ONE_CHAT = ["art", "web", "ui"];
// Default caps allow 1 active deliver per project and 2 explore: one of each kind per lane fits.
const kindOf = lane => lane === "art" ? "deliver" : "explore";

function setup(t) {
  const homeDir = mkdtempSync(join(tmpdir(), "revert-all-"));
  const oldHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = homeDir;
  t.after(() => { process.env.VIBESQUAD_HOME = oldHome; });
  const file = join(homeDir, "teams.json");
  const team = {
    id: "site", direction: { polishStopped: true },
    lanes: [{ id: "art" }, { id: "web" }, { id: "ui" }, { id: "docs", controller: "classic" }, { id: "plain" }],
  };
  const other = { id: "other", lanes: [{ id: "art" }] };
  writeFileSync(file, JSON.stringify({ teams: [team, other] }));
  const opts = { homeDir, rootDir: homeDir, appendLog() {} };
  const patch = op => patchTeamsRegistryAsync(op, homeDir);
  const setLane = async (teamId, laneId, controller) => {
    const r = await patch({ op: "setLaneController", teamId, laneId, controller });
    assert.equal(r.status, 200);
  };
  const flipAll = async () => { for (const lane of ONE_CHAT) await setLane("site", lane, "one-chat"); };
  const revertAll = extra => patch({ op: "revertAllControllers", teamId: "site", ...extra });
  const registry = () => JSON.parse(readFileSync(file, "utf8"));
  // Count registry renames (writeRegistryAtomic's single commit point) to prove one write per op.
  const renames = [];
  const realRename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === file) renames.push(to);
    return realRename(from, to);
  });
  const restored = [];
  t.after(onClassicRestored((f, teamId, laneId) => { if (f === file) restored.push(`${teamId}/${laneId}`); }));
  return { opts, file, team, other, patch, setLane, flipAll, revertAll, registry, renames, restored };
}

test("revert-all puts every one-chat lane back on classic in one write and reports the lanes", async t => {
  const { file, flipAll, revertAll, registry, renames, restored } = setup(t);
  await flipAll();
  renames.length = 0;
  const before = teamsRevision(file);
  // The listener runs after the write: the registry it sees already has every lane back on classic.
  const seen = [];
  t.after(onClassicRestored((f, teamId, laneId) => {
    if (f !== file) return;
    seen.push([laneId, registry().teams[0].lanes.filter(l => l.controller === "one-chat").length]);
  }));
  const r = await revertAll({ revision: before });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.reverted, ONE_CHAT);
  assert.equal(r.body.teamId, "site");
  assert.equal(renames.length, 1);
  assert.notEqual(r.body.revision, before);
  assert.equal(r.body.revision, teamsRevision(file));
  for (const lane of ONE_CHAT) {
    // W2-2: the lane override is cleared and the team default is classic, so the lane is effectively classic.
    assert.equal(registry().teams[0].lanes.find(l => l.id === lane).controller, undefined, lane);
    assert.equal(laneControllerOf("site", lane, registry()), "classic");
  }
  assert.deepEqual(restored, ONE_CHAT.map(l => "site/" + l));
  assert.deepEqual(seen, ONE_CHAT.map(l => [l, 0]));
});

test("revert-all is idempotent: a repeat reverts 0 lanes, writes nothing and fires no listener", async t => {
  const { file, flipAll, revertAll, renames, restored } = setup(t);
  await flipAll();
  assert.equal((await revertAll()).body.reverted.length, 3);
  renames.length = 0;
  restored.length = 0;
  const bytes = readFileSync(file, "utf8");
  const rev = teamsRevision(file);
  const again = await revertAll();
  assert.equal(again.status, 200);
  assert.deepEqual(again.body.reverted, []);
  assert.equal(again.body.revision, rev);
  // A matching revision on the no-op still answers 200 with the same revision.
  assert.deepEqual((await revertAll({ revision: rev })).body.reverted, []);
  assert.equal(renames.length, 0);
  assert.deepEqual(restored, []);
  assert.equal(readFileSync(file, "utf8"), bytes);
});

test("a stale revision is refused with 409 and no write", async t => {
  const { file, flipAll, revertAll, registry, renames, restored } = setup(t);
  const stale = teamsRevision(file);
  await flipAll();
  renames.length = 0;
  restored.length = 0;
  const bytes = readFileSync(file, "utf8");
  const r = await revertAll({ revision: stale });
  assert.equal(r.status, 409);
  assert.equal(r.body.revision, teamsRevision(file));
  assert.equal(renames.length, 0);
  assert.deepEqual(restored, []);
  assert.equal(readFileSync(file, "utf8"), bytes);
  for (const lane of ONE_CHAT) assert.equal(laneControllerOf("site", lane, registry()), "one-chat");
});

test("bad and unknown teams are refused without a write", async t => {
  const { patch, flipAll, renames } = setup(t);
  await flipAll();
  renames.length = 0;
  assert.equal((await patch({ op: "revertAllControllers" })).status, 400);
  assert.equal((await patch({ op: "revertAllControllers", teamId: "" })).status, 400);
  assert.equal((await patch({ op: "revertAllControllers", teamId: "nope" })).status, 404);
  assert.equal(renames.length, 0);
  // Team ids match case-insensitively, like every registry op.
  assert.deepEqual((await patch({ op: "revertAllControllers", teamId: "SITE" })).body.reverted, ONE_CHAT);
});

test("sibling classic lanes stay classic, other Squads and team direction are untouched", async t => {
  const { team, other, setLane, flipAll, revertAll, registry } = setup(t);
  await flipAll();
  await setLane("other", "art", "one-chat");
  const r = await revertAll();
  assert.deepEqual(r.body.reverted, ONE_CHAT);
  const after = registry();
  assert.deepEqual(after.teams[0].direction, team.direction);
  // W2-2: the explicit classic override is cleared too; docs and plain follow the classic team default.
  assert.deepEqual(after.teams[0].lanes.find(l => l.id === "docs"), { id: "docs" });
  assert.deepEqual(after.teams[0].lanes.find(l => l.id === "plain"), { id: "plain" });
  assert.equal(after.teams[0].controller, "classic");
  assert.deepEqual(r.body.cleared, ["art", "web", "ui", "docs"]);
  assert.deepEqual(after.teams[1], { ...other, lanes: [{ id: "art", controller: "one-chat" }] });
  assert.equal(laneControllerOf("other", "art", after), "one-chat");
  // W2-2 accepts a team-level controller, but only classic or one-chat.
  const teams = after.teams.map((t, i) => i === 0 ? { ...t, controller: "one-chat" } : t);
  assert.doesNotThrow(() => validateTeamsBody(teams));
  assert.throws(() => validateTeamsBody(teams.map((t, i) => i === 0 ? { ...t, controller: "auto" } : t)), /controller must be classic or one-chat/);
});

test("a throwing listener neither splits the write nor starves the other lanes' listeners", async t => {
  const { flipAll, revertAll, registry, renames, restored } = setup(t);
  await flipAll();
  renames.length = 0;
  const warn = t.mock.method(console, "warn", () => {});
  // setup's listener runs before the thrower; `late` runs after it.
  t.after(onClassicRestored(() => { throw new Error("boom"); }));
  const late = [];
  t.after(onClassicRestored((f, teamId, laneId) => late.push(laneId)));
  const r = await revertAll();
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.reverted, ONE_CHAT);
  assert.equal(renames.length, 1);
  for (const lane of ONE_CHAT) assert.equal(laneControllerOf("site", lane, registry()), "classic");
  assert.deepEqual(restored, ONE_CHAT.map(l => "site/" + l));
  assert.deepEqual(late, ONE_CHAT);
  assert.equal(warn.mock.calls.filter(c => /Classic resume listener failed/.test(String(c.arguments[0]))).length, 3);
});

test("revert-all re-primes each idle lead once from its latest checkpoint, keeps workers and loses no work", async t => {
  const { opts, flipAll, revertAll } = setup(t);
  const agents = ONE_CHAT.map(lead);
  const worker = { id: "writer", status: "running", labels: { team: "site", lane: "art", role: "worker" } };
  agents.push(worker);
  const works = {};
  for (const lane of ONE_CHAT) {
    works[lane] = await createWork({ project: "site", lane, kind: kindOf(lane), state: "active",
      ...(lane === "art" ? { writerProvenance: [{ agentId: worker.id }] } : {}) }, opts);
  }
  const sent = [];
  const kick = createIdleLaneKick({
    rootDir: opts.rootDir, baseHome: opts.homeDir, idleMs: 600_000, listAgents: () => agents,
    openWork: () => [], armedOwners: () => new Set(), openNeedsYou: () => false,
    send: (id, text) => sent.push({ id, text }), log() {},
  });
  await flipAll();
  await kick.tick();
  assert.deepEqual(sent, []);
  const saved = {};
  for (const lane of ONE_CHAT) {
    await checkpointWork(works[lane].workId, { nextAction: "older " + lane }, opts);
    saved[lane] = await checkpointWork(works[lane].workId, { nextAction: "verify " + lane }, opts);
  }
  const state = () => readFileSync(join(opts.homeDir, "studio-scheduler", "state.json"), "utf8");
  const before = state();
  const workBefore = Object.fromEntries(ONE_CHAT.map(l => [l, getWork(works[l].workId, opts)]));
  assert.equal((await revertAll()).body.reverted.length, 3);
  await kick.tick();
  await kick.tick();
  assert.deepEqual(sent.map(s => s.id).sort(), [...ONE_CHAT].sort());
  for (const lane of ONE_CHAT) {
    const msg = sent.find(s => s.id === lane).text;
    assert.match(msg, /Classic control restored/);
    for (const ref of [works[lane].workId, saved[lane].checkpoints.at(-1).id, "verify " + lane]) assert.ok(msg.includes(ref), lane + " " + ref);
    assert.ok(!msg.includes("older " + lane), lane);
  }
  assert.ok(sent.find(s => s.id === "art").text.includes("- worker writer"));
  assert.equal(worker.status, "running");
  // Zero lost work records: scheduler state is byte-identical across the revert.
  assert.equal(state(), before);
  for (const lane of ONE_CHAT) assert.deepEqual(getWork(works[lane].workId, opts), workBefore[lane]);
});

test("production listener catches a revert-all that lands between two ticks, once per lane", async t => {
  const { opts, flipAll, revertAll } = setup(t);
  const agents = ONE_CHAT.map(lead);
  const sent = [];
  const works = {};
  for (const lane of ONE_CHAT) works[lane] = await createWork({ project: "site", lane, kind: kindOf(lane), state: "active" }, opts);
  const runner = {
    listAgents: () => agents, fetchAgent: async id => ({ agent: agents.find(a => a.id === id) }),
    sendAgentPrompt: (id, text) => sent.push({ id, text }),
  };
  const loop = startIdleLaneKick({ runner, rootDir: opts.rootDir,
    openNeedsYou: () => false, armedOwners: () => new Set(), openWork: () => [] });
  t.after(loop.stop);
  await loop.tick();
  sent.length = 0;
  // No tick sees the one-chat window: only the restore listener can tell the kicker.
  await flipAll();
  for (const lane of ONE_CHAT) await checkpointWork(works[lane].workId, { nextAction: "go " + lane }, opts);
  await revertAll();
  await loop.tick();
  await loop.tick();
  assert.deepEqual(sent.map(s => s.id).sort(), [...ONE_CHAT].sort());
  for (const lane of ONE_CHAT) assert.ok(sent.find(s => s.id === lane).text.includes("go " + lane));
});

test("owner HTTP PATCH and `vs controller revert-all` CLI; agents are refused", async t => {
  const { opts, file, flipAll, registry } = setup(t);
  const api = createVibesquadMiddleware(opts.rootDir, { ...opts, backend: { listAgents: async () => [] },
    verifyAgent: async ({ id }) => ({ id, team: "site", lane: "art", role: "lead" }) });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  const owner = { "x-vibesquad-token": getLocalToken(), "content-type": "application/json" };
  const agent = { "content-type": "application/json", "x-vs-agent-id": "rn-test", "x-vs-agent-token": "verified" };
  const send = (headers, body) => fetch(`http://127.0.0.1:${port}/api/teams`, { method: "PATCH", headers, body: JSON.stringify(body) });
  await flipAll();
  for (const headers of [{ "content-type": "application/json" }, agent]) {
    const r = await send(headers, { op: "revertAllControllers", teamId: "site" });
    assert.equal(r.status, 403);
    await r.text();
  }
  for (const lane of ONE_CHAT) assert.equal(laneControllerOf("site", lane, registry()), "one-chat");
  const ok = await send(owner, { op: "revertAllControllers", teamId: "site", revision: teamsRevision(file) });
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).reverted, ONE_CHAT);

  assert.ok(KNOWN_VERBS.includes("controller"));
  const env = { VIBESQUAD_HOME: process.env.VIBESQUAD_HOME, VIBESQUAD_PORT: port };
  const cli = async (...args) => {
    const flags = parseArgs(["controller", ...args]);
    flags._.shift();
    let text = "";
    assert.equal(await commandController(flags, { env }, s => { text += s; }), 0);
    return text;
  };
  await flipAll();
  const json = JSON.parse(await cli("revert-all", "--team", "site", "--json"));
  assert.deepEqual(json.reverted, ONE_CHAT);
  assert.equal(json.teamId, "site");
  assert.equal(json.revision, teamsRevision(file));
  assert.match(await cli("revert-all", "--team", "site"), /site: no one-chat lanes; nothing to revert/);
  await flipAll();
  assert.match(await cli("revert-all", "--team", "site"), /site: 3 lane\(s\) back to classic: art, web, ui/);
  await assert.rejects(cli("revert-all", "--team", "site", "--revision", "0".repeat(40)), /409/);
  await assert.rejects(cli("revert-all", "--team", "nope"), /404/);
  await assert.rejects(cli("flip"), /usage: vs controller revert-all/);
  await assert.rejects(commandController({ _: ["revert-all"], team: "site" }, { env: { VS_AGENT_ID: "rn-test" } }), /owner verb/);
  await assert.rejects(commandController({ _: ["revert-all"], team: "site" }, { env: { VS_AGENT_TOKEN: "x" } }), /owner verb/);
});

// ---- W2-1 review (gpt-6.2-sol FAIL on 9face1f6) regressions ----

function cliHarness(t, teams) {
  const homeDir = mkdtempSync(join(tmpdir(), "revert-all-review-"));
  const oldHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = homeDir;
  t.after(() => { process.env.VIBESQUAD_HOME = oldHome; });
  const file = join(homeDir, "teams.json");
  writeFileSync(file, JSON.stringify({ teams }, null, 2) + "\n");
  const bodies = [];
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    bodies.push(body);
    requests.push({ method: req.method, path: req.url });
    const r = await patchTeamsRegistryAsync(body, homeDir);
    res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  const env = { VIBESQUAD_HOME: homeDir };
  const cli = async (...args) => {
    if (!server.listening) await once(server, "listening");
    env.VIBESQUAD_PORT = server.address().port;
    const flags = parseArgs(["controller", ...args]);
    flags._.shift();
    let text = "";
    assert.equal(await commandController(flags, { env }, s => { text += s; }), 0);
    return text;
  };
  return { file, bodies, requests, cli, registry: () => JSON.parse(readFileSync(file, "utf8")) };
}

test("review MEDIUM: --team matches the exact Squad id before a display name; ambiguous names error", async t => {
  const { bodies, cli, registry } = cliHarness(t, [
    { id: "other", name: "site", controller: "one-chat", lanes: [{ id: "art" }] },
    { id: "site", name: "Website", controller: "one-chat", lanes: [{ id: "web" }] },
    { id: "twin-a", name: "Twin", lanes: [] },
    { id: "twin-b", name: "twin", lanes: [] },
  ]);
  const json = JSON.parse(await cli("revert-all", "--team", "site", "--json"));
  assert.equal(json.teamId, "site");
  assert.deepEqual(json.reverted, ["web"]);
  assert.equal(laneControllerOf("site", "web", registry()), "classic");
  // The Squad merely NAMED "site" is untouched.
  assert.equal(laneControllerOf("other", "art", registry()), "one-chat");
  // A unique display name still resolves; set-project uses the same lookup.
  assert.match(await cli("set-project", "one-chat", "--team", "Website"), /^site: project default one-chat/);
  assert.equal(bodies.at(-1).teamId, "site");
  const n = bodies.length;
  for (const verb of [["revert-all"], ["set-project", "classic"]]) {
    await assert.rejects(cli(...verb, "--team", "twin"), /matches several Squads by name: twin-a \("Twin"\), twin-b \("twin"\)/);
  }
  assert.equal(bodies.length, n, "an ambiguous --team never reaches the server");
});

test("review LOW: an empty or malformed --revision is refused instead of dropping the guard", async t => {
  const { bodies, cli } = cliHarness(t, [{ id: "site", controller: "one-chat", lanes: [{ id: "web" }] }]);
  for (const verb of [["revert-all"], ["set-project", "classic"]]) {
    for (const bad of ["--revision=", "--revision=   ", "--revision=12", "--revision=stale"]) {
      await assert.rejects(cli(...verb, "--team", "site", bad), /--revision needs a teams\.json revision/, bad);
    }
    await assert.rejects(commandController({ _: verb, team: "site", revision: true }, { env: {} }), /--revision needs/);
  }
  assert.equal(bodies.length, 0);
});

test("review LOW: revert-all/set-project leave other Squads' fields byte-identical (no releaseFreeze trim)", async t => {
  const { file } = setup(t);
  const cur = JSON.parse(readFileSync(file, "utf8"));
  cur.teams[0].direction.releaseFreeze = { commit: "abc1234", at: "2026-12-18T12:00:00Z", release: "  v2.0  " };
  cur.teams[1].direction = { releaseFreeze: { commit: "abc1234", at: "2026-12-18T12:00:00Z", release: "  v1.0  " } };
  writeFileSync(file, JSON.stringify(cur, null, 2) + "\n");
  const otherBytes = () => JSON.stringify(JSON.parse(readFileSync(file, "utf8")).teams[1]);
  const before = otherBytes();
  for (const op of [
    { op: "setProjectController", teamId: "site", controller: "one-chat" },
    { op: "revertAllControllers", teamId: "site" },
    { op: "setLaneController", teamId: "site", laneId: "art", controller: "one-chat" },
  ]) {
    const r = await patchTeamsRegistryAsync(op, process.env.VIBESQUAD_HOME);
    assert.equal(r.status, 200, op.op);
    assert.equal(otherBytes(), before, op.op);
    // The target Squad's unrelated direction field is not rewritten either.
    assert.equal(JSON.parse(readFileSync(file, "utf8")).teams[0].direction.releaseFreeze.release, "  v2.0  ", op.op);
    assert.ok(readFileSync(file, "utf8").includes('"release": "  v1.0  "'), op.op);
  }
  // A write that supplies the direction still normalizes it (setDirection keeps its old behaviour).
  const r = await patchTeamsRegistryAsync({ op: "setDirection", teamId: "other", direction: { releaseFreeze: { commit: "abc1234", at: "2026-12-18T12:00:00Z", release: " v3 " } } }, process.env.VIBESQUAD_HOME);
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).teams[1].direction.releaseFreeze.release, "v3");
});

test("I4 review LOW (b8a3fb61 MED2): a duplicated lane id faults the registry: 409 REGISTRY_AMBIGUOUS, reads classic", async t => {
  const { file, restored } = setup(t);
  const cur = JSON.parse(readFileSync(file, "utf8"));
  cur.teams[0].lanes.push({ id: "web", controller: "one-chat" });
  writeFileSync(file, JSON.stringify(cur));
  assert.throws(() => validateTeamsBody(cur.teams), /duplicate id \(case-insensitive\): team site lane web\/web/);
  const bytes = readFileSync(file, "utf8");
  const r = await patchTeamsRegistryAsync({ op: "revertAllControllers", teamId: "site" }, process.env.VIBESQUAD_HOME);
  // Rebuild R1: a faulted registry refuses every write entry with one 409 REGISTRY_AMBIGUOUS.
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "REGISTRY_AMBIGUOUS");
  assert.deepEqual(r.body.collisions, ["team site lane web/web"]);
  assert.match(r.body.error, /team site lane web\/web/);
  assert.equal(readFileSync(file, "utf8"), bytes);
  assert.deepEqual(restored, []);
  assert.equal(laneControllerOf("site", "web", cur), "classic");
  assert.equal(laneControllerOf("site", "art", cur), "classic", "whole-registry fault: even a unique one-chat lane reads classic");
});

test("review MEDIUM3 (sol 4ae872db): implicit --team (VS_TEAM id) resolves exact-id-first; `--team=` is an error", async t => {
  const { bodies, cli, registry } = cliHarness(t, [
    { id: "other", name: "site", controller: "one-chat", lanes: [{ id: "art" }] },
    { id: "site", name: "Website", controller: "one-chat", lanes: [{ id: "web" }] },
  ]);
  const saved = { VS_TEAM: process.env.VS_TEAM, VS_LANE: process.env.VS_LANE, VS_AGENT_ID: process.env.VS_AGENT_ID, PASEO_AGENT_ID: process.env.PASEO_AGENT_ID };
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  for (const k of ["VS_LANE", "VS_AGENT_ID", "PASEO_AGENT_ID"]) delete process.env[k];
  process.env.VS_TEAM = "site";
  for (const verb of [["revert-all"], ["set-project", "classic"]]) {
    await assert.rejects(cli(...verb, "--team="), /--team needs a Squad id/);
    await assert.rejects(cli(...verb, "--team=   "), /--team needs a Squad id/);
  }
  assert.equal(bodies.length, 0, "an empty --team never reaches the server");
  const json = JSON.parse(await cli("revert-all", "--json"));
  assert.equal(bodies.at(-1).teamId, "site");
  assert.equal(json.teamId, "site");
  assert.equal(laneControllerOf("site", "web", registry()), "classic");
  assert.equal(laneControllerOf("other", "art", registry()), "one-chat", "the Squad merely NAMED site is untouched");
  await cli("set-project", "one-chat");
  assert.equal(bodies.at(-1).teamId, "site");
  assert.equal(laneControllerOf("other", "art", registry()), "one-chat");
});

test("controller set-lane writes an explicit override or restores inheritance", async t => {
  const { bodies, cli, file, registry, requests } = cliHarness(t, [
    { id: "site", name: "Website", controller: "one-chat", lanes: [{ id: "art" }] },
  ]);
  for (const [value, controller] of [["one_chat", "one-chat"], ["classic", "classic"], ["inherit", null]]) {
    const revision = teamsRevision(file);
    const args = value === "classic" ? ["classic", "--lane", "@art"] : ["@art", value];
    const result = JSON.parse(await cli("set-lane", ...args, "--team", "Website", "--revision", revision, "--json"));
    assert.deepEqual(requests.at(-1), { method: "PATCH", path: "/api/teams" });
    assert.deepEqual(bodies.at(-1), { op: "setLaneController", teamId: "site", laneId: "art", controller, revision });
    assert.equal(result.controller, controller);
    assert.equal(registry().teams[0].lanes[0].controller, controller ?? undefined);
  }
  await assert.rejects(cli("set-lane", "art", "invalid", "--team", "site"), /classic.*one-chat.*inherit/);
  await assert.rejects(cli("set-lane", "art", "classic", "--lane", "other"), /lane/);
  assert.equal(bodies.length, 3);
});
