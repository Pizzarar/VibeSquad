// One Chat W2-2 rebuild (R2): a team-level project default controller with per-lane override, the setProjectController
// op, and revert-all clearing both in one write. Ported from onechat-w2-2 test/onechat-project-controller.test.mjs
// (controller-only cases; note §3). Ambiguous-registry cases retargeted to 409 REGISTRY_AMBIGUOUS + whole-registry
// classic reads. Scheduler cases (idea-2716 project hold/park/release scope, legacy release replay, 065871dc slot
// transfer) belong to rebuild block B and are not here.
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
import { hasPilotLanes } from "../server/lead-handoff.mjs";
import {
  laneControllerOf, onClassicRestored, patchTeamsRegistryAsync, projectControllerOf, teamsRevision, validateTeamsBody,
  writeTeamsRegistryAsync,
} from "../server/teams-file.mjs";
import { commandController, parseArgs } from "../cli/vs.mjs";

function setup(t, team = { id: "site", direction: { polishStopped: true }, lanes: [{ id: "art" }, { id: "web" }, { id: "ui" }] }) {
  const homeDir = mkdtempSync(join(tmpdir(), "project-controller-"));
  const oldHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = homeDir;
  t.after(() => { process.env.VIBESQUAD_HOME = oldHome; });
  const file = join(homeDir, "teams.json");
  const other = { id: "other", lanes: [{ id: "art" }] };
  writeFileSync(file, JSON.stringify({ teams: [team, other] }));
  const patch = op => patchTeamsRegistryAsync(op, homeDir);
  const setProject = (controller, extra) => patch({ op: "setProjectController", teamId: "site", controller, ...extra });
  const setLane = (laneId, controller) => patch({ op: "setLaneController", teamId: "site", laneId, controller });
  const registry = () => JSON.parse(readFileSync(file, "utf8"));
  const eff = (laneId, teamId = "site") => laneControllerOf(teamId, laneId, registry());
  const renames = [];
  const realRename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === file) renames.push(to);
    return realRename(from, to);
  });
  const restored = [];
  t.after(onClassicRestored((f, teamId, laneId) => { if (f === file) restored.push(`${teamId}/${laneId}`); }));
  return { homeDir, file, team, other, patch, setProject, setLane, registry, eff, renames, restored };
}

test("lanes inherit the project default; new lanes inherit; unknown lanes and other teams stay classic", async t => {
  const { homeDir, setProject, registry, eff, renames, restored } = setup(t);
  const r = await setProject("one-chat");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.changed, ["art", "web", "ui"]);
  assert.deepEqual(r.body.overrides, []);
  assert.equal(r.body.revision, teamsRevision(join(homeDir, "teams.json")));
  assert.equal(renames.length, 1);
  assert.deepEqual(restored, [], "a one-chat flip fires no restore listener");
  for (const lane of ["art", "web", "ui"]) assert.equal(eff(lane), "one-chat");
  assert.equal(projectControllerOf("SITE", registry()), "one-chat");
  assert.equal(eff("not-registered"), "classic");
  assert.equal(eff("art", "other"), "classic");
  assert.equal(projectControllerOf("other", registry()), "classic");
  assert.deepEqual(registry().teams[0].direction, { polishStopped: true });
  // A lane added later (full registry write, no controller field) inherits the project default.
  const cur = registry();
  cur.teams[0].lanes.push({ id: "docs" });
  assert.equal((await writeTeamsRegistryAsync({ ...cur, revision: teamsRevision(join(homeDir, "teams.json")) }, homeDir)).status, 200);
  assert.equal(eff("docs"), "one-chat");
  assert.equal(hasPilotLanes({ rootDir: homeDir }), true);
});

test("a lane override beats the default both ways and is reported", async t => {
  const { setProject, setLane, eff, restored } = setup(t);
  assert.equal((await setLane("art", "classic")).status, 200);
  assert.equal((await setLane("web", "one-chat")).status, 200);
  const flip = await setProject("one-chat");
  assert.deepEqual(flip.body.changed, ["ui"]);
  assert.deepEqual(flip.body.overrides, ["art"]);
  assert.equal(eff("art"), "classic");
  assert.equal(eff("web"), "one-chat");
  assert.equal(eff("ui"), "one-chat");
  restored.length = 0;
  const back = await setProject("classic");
  assert.deepEqual(back.body.changed, ["ui"]);
  assert.deepEqual(back.body.overrides, ["web"]);
  assert.equal(eff("web"), "one-chat", "an explicit one-chat lane keeps its override under a classic default");
  assert.deepEqual(restored, ["site/ui"], "listener only for the lane whose effective controller changed");
});

test("revert-all sets the default to classic and clears every override in ONE write", async t => {
  const { patch, setProject, setLane, registry, eff, renames, restored } = setup(t);
  await setLane("art", "classic");
  await setLane("web", "one-chat");
  await setProject("one-chat");
  renames.length = 0;
  restored.length = 0;
  const r = await patch({ op: "revertAllControllers", teamId: "site" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.reverted, ["web", "ui"]);
  assert.deepEqual(r.body.cleared, ["art", "web"]);
  assert.equal(renames.length, 1);
  assert.deepEqual(restored, ["site/web", "site/ui"]);
  const site = registry().teams[0];
  assert.equal(site.controller, "classic");
  assert.ok(site.lanes.every(l => l.controller === undefined));
  for (const lane of ["art", "web", "ui"]) assert.equal(eff(lane), "classic");
  assert.deepEqual(registry().teams[1], { id: "other", lanes: [{ id: "art" }] });
  // Idempotent: a repeat writes nothing and fires nothing.
  renames.length = 0;
  restored.length = 0;
  const again = await patch({ op: "revertAllControllers", teamId: "site" });
  assert.deepEqual([again.body.reverted, again.body.cleared, renames.length, restored], [[], [], 0, []]);
});

test("stale revision, bad input and a same-default repeat never write", async t => {
  const { file, setProject, eff, renames, restored } = setup(t);
  const stale = teamsRevision(file);
  await setProject("one-chat");
  renames.length = 0;
  const bytes = readFileSync(file, "utf8");
  const r = await setProject("classic", { revision: stale });
  assert.equal(r.status, 409);
  assert.equal(r.body.revision, teamsRevision(file));
  for (const bad of ["", "ONE-CHAT", "auto", null, undefined, 1]) assert.equal((await setProject(bad)).status, 400);
  assert.equal((await patchTeamsRegistryAsync({ op: "setProjectController", controller: "classic" }, process.env.VIBESQUAD_HOME)).status, 400);
  assert.equal((await patchTeamsRegistryAsync({ op: "setProjectController", teamId: "nope", controller: "classic" }, process.env.VIBESQUAD_HOME)).status, 404);
  const same = await setProject("one-chat", { revision: teamsRevision(file) });
  assert.equal(same.status, 200);
  assert.deepEqual(same.body.changed, []);
  assert.equal(renames.length, 0);
  assert.deepEqual(restored, []);
  assert.equal(readFileSync(file, "utf8"), bytes);
  assert.equal(eff("art"), "one-chat");
  // Setting classic on a team with no field is also a no-write no-op.
  const { setProject: freshSet, renames: freshRenames } = setup(t);
  assert.deepEqual((await freshSet("classic")).body.changed, []);
  assert.equal(freshRenames.length, 0);
});

test("old lane-only registries (no team field) behave exactly as before", async t => {
  const legacy = { id: "site", lanes: [{ id: "art", controller: "one-chat" }, { id: "web", controller: "classic" }, { id: "ui" }] };
  const { homeDir, registry, eff, setLane, restored } = setup(t, legacy);
  assert.doesNotThrow(() => validateTeamsBody(registry().teams));
  assert.deepEqual(["art", "web", "ui"].map(l => eff(l)), ["one-chat", "classic", "classic"]);
  assert.equal(projectControllerOf("site", registry()), "classic");
  assert.equal(hasPilotLanes({ rootDir: homeDir }), true);
  // W1 Reject path is unchanged: explicit classic, listener once.
  await setLane("art", "classic");
  assert.equal(eff("art"), "classic");
  assert.deepEqual(restored, ["site/art"]);
  assert.equal(registry().teams[0].controller, undefined);
  assert.equal(hasPilotLanes({ rootDir: homeDir }), false);
});

test("owner HTTP PATCH and `vs controller set-project`; agents refused", async t => {
  const { homeDir, file, eff } = setup(t);
  const opts = { homeDir, rootDir: homeDir, appendLog() {} };
  const api = createVibesquadMiddleware(homeDir, { ...opts, backend: { listAgents: async () => [] },
    verifyAgent: async ({ id }) => ({ id, team: "site", lane: "art", role: "lead" }) });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  const send = (headers, body) => fetch(`http://127.0.0.1:${port}/api/teams`, { method: "PATCH", headers, body: JSON.stringify(body) });
  const agent = { "content-type": "application/json", "x-vs-agent-id": "rn-test", "x-vs-agent-token": "verified" };
  for (const headers of [{ "content-type": "application/json" }, agent]) {
    const r = await send(headers, { op: "setProjectController", teamId: "site", controller: "one-chat" });
    assert.equal(r.status, 403);
    await r.text();
  }
  assert.equal(eff("art"), "classic");
  const owner = { "x-vibesquad-token": getLocalToken(), "content-type": "application/json" };
  const ok = await send(owner, { op: "setProjectController", teamId: "site", controller: "one-chat", revision: teamsRevision(file) });
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).changed, ["art", "web", "ui"]);

  const env = { VIBESQUAD_HOME: process.env.VIBESQUAD_HOME, VIBESQUAD_PORT: port };
  const cli = async (...args) => {
    const flags = parseArgs(["controller", ...args]);
    flags._.shift();
    let text = "";
    assert.equal(await commandController(flags, { env }, s => { text += s; }), 0);
    return text;
  };
  assert.match(await cli("set-project", "classic", "--team", "site"), /site: project default classic; 3 lane\(s\) changed: art, web, ui/);
  const { runId, ...json } = JSON.parse(await cli("set-project", "one-chat", "--team", "site", "--json"));
  assert.deepEqual(json, { teamId: "site", controller: "one-chat", changed: ["art", "web", "ui"], overrides: [], revision: teamsRevision(file) });
  // Feature waves F2: the server mints the controller-run id on the flip and stores it in scheduler state.
  assert.match(runId, /^[0-9a-f-]{36}$/);
  assert.equal(JSON.parse(readFileSync(join(homeDir, "studio-scheduler", "state.json"), "utf8")).projects.site.controllerRun.runId, runId);
  await assert.rejects(cli("set-project", "one-chat", "--team", "site", "--revision", "0".repeat(40)), /409/);
  await assert.rejects(cli("set-project", "preview", "--team", "site"), /usage: vs controller revert-all[\s\S]*set-project/);
  await assert.rejects(cli("set-project"), /usage/);
  await assert.rejects(commandController({ _: ["set-project", "classic"], team: "site" }, { env: { VS_AGENT_ID: "rn-test" } }), /owner verb/);
});

test("I4 (b8a3fb61 MED2, retargeted): case-duplicate lane rows fault the whole registry: 409 REGISTRY_AMBIGUOUS, reads classic", async t => {
  const { file, patch, registry, restored } = setup(t);
  const cur = registry();
  cur.teams[0].controller = "one-chat";
  cur.teams[0].lanes = [{ id: "art" }, { id: "WEB", controller: "one-chat" }, { id: "web", controller: "one-chat" }, { id: "ui" }];
  cur.teams[1].controller = "one-chat";
  writeFileSync(file, JSON.stringify(cur));
  t.mock.method(console, "warn", () => {});
  // Fail closed: the ambiguous lane, its unambiguous siblings and the other Squad all read classic.
  for (const [team, lane] of [["site", "web"], ["site", "art"], ["other", "art"]]) {
    assert.equal(laneControllerOf(team, lane, registry()), "classic", `${team}/${lane}`);
  }
  assert.equal(projectControllerOf("site", registry()), "classic");
  const bytes = readFileSync(file, "utf8");
  for (const op of [{ op: "revertAllControllers", teamId: "site" }, { op: "setProjectController", teamId: "other", controller: "classic" }]) {
    const r = await patch(op);
    assert.deepEqual([r.status, r.body.code, r.body.collisions], [409, "REGISTRY_AMBIGUOUS", ["team site lane WEB/web"]], JSON.stringify(op));
  }
  assert.equal(readFileSync(file, "utf8"), bytes);
  assert.deepEqual(restored, []);
});

test("I4 (b8a3fb61 MED2, retargeted): case-colliding Squad ids refuse every write with 409 REGISTRY_AMBIGUOUS and read classic", async t => {
  const { file, patch, registry, restored } = setup(t);
  const cur = registry();
  cur.teams = [
    { id: "site", controller: "one-chat", lanes: [{ id: "art" }] },
    { id: "SITE", controller: "one-chat", lanes: [{ id: "art" }] },
    { id: "ok", controller: "one-chat", lanes: [{ id: "art" }] },
  ];
  writeFileSync(file, JSON.stringify(cur));
  t.mock.method(console, "warn", () => {});
  const bytes = readFileSync(file, "utf8");
  for (const op of [{ op: "revertAllControllers", teamId: "SITE" }, { op: "revertAllControllers", teamId: "site" },
    { op: "setProjectController", teamId: "site", controller: "classic" },
    { op: "setLaneController", teamId: "SITE", laneId: "art", controller: "classic" },
    // Even an op on the unambiguous Squad waits until the registry is fixed: nothing resolves by guess.
    { op: "setProjectController", teamId: "ok", controller: "classic" }, { op: "createFolder", name: "X" }]) {
    const res = await patch(op);
    assert.equal(res.status, 409, JSON.stringify(op));
    assert.equal(res.body.code, "REGISTRY_AMBIGUOUS", JSON.stringify(op));
    assert.deepEqual(res.body.collisions, ["team site/SITE"]);
  }
  assert.equal(readFileSync(file, "utf8"), bytes);
  assert.deepEqual(restored, []);
  // Whole-registry fault (Hub36 12-18): the clean Squad reads classic too until the owner fixes teams.json.
  for (const id of ["site", "SITE", "Site", "ok"]) {
    assert.equal(laneControllerOf(id, "art", registry()), "classic", id);
    assert.equal(projectControllerOf(id, registry()), "classic", id);
  }
});

test("review LOW: a present-but-invalid PATCH revision is a 400 and never writes", async t => {
  const { file, patch, eff } = setup(t);
  const bytes = readFileSync(file, "utf8");
  for (const revision of [0, null, 1.5, -1, "", "  ", true, {}, []]) {
    for (const op of [{ op: "setProjectController", teamId: "site", controller: "one-chat" }, { op: "revertAllControllers", teamId: "site" },
      { op: "setLaneController", teamId: "site", laneId: "art", controller: "one-chat" }, { op: "createFolder", name: "X" }]) {
      const r = await patch({ ...op, revision });
      assert.equal(r.status, 400, `${op.op} revision=${JSON.stringify(revision)}`);
    }
  }
  assert.equal(readFileSync(file, "utf8"), bytes);
  assert.equal(eff("art"), "classic");
  assert.equal((await patch({ op: "setProjectController", teamId: "site", controller: "one-chat", revision: teamsRevision(file) })).status, 200);
});

test("review LOW (065871dc): canonical registry rows round-trip byte-identically through controller PATCHes", async t => {
  const { file, setProject, setLane, patch } = setup(t);
  const canonical = registry => JSON.stringify(registry, null, 2) + "\n";
  // The live registry shape: canonical 2-space JSON with the seeded lead token fields and permanent Sleep folder.
  const rows = {
    teams: [
      { id: "site", name: "Café ✓ \"quoted\"", direction: { polishStopped: true }, lanes: [{ id: "art" }, { id: "web" }, { id: "ui" }] },
      { id: "other", name: "Other Squad", folder: "Now", lanes: [{ id: "art", controller: "one-chat" }] },
    ],
    folders: [{ name: "Now", asleep: false }, { name: "Sleep", asleep: true }],
    leadHandoffTokens: 100000, leadFlagTokens: 100000, leadAutoHandoffTokens: 250000, leadHardCapTokens: 300000,
  };
  writeFileSync(file, canonical(rows));
  const otherRow = text => text.slice(text.indexOf('    {\n      "id": "other"'), text.indexOf('  "folders"'));
  const otherBytes = otherRow(canonical(rows));
  for (const op of [() => setProject("one-chat"), () => setLane("web", "classic"), () => patch({ op: "revertAllControllers", teamId: "site" })]) {
    const r = await op();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const text = readFileSync(file, "utf8");
    assert.equal(text, canonical(JSON.parse(text)), "the file stays canonical");
    assert.equal(otherRow(text), otherBytes, "the untouched Squad's canonical row bytes are unchanged");
  }
  // Only the controller field changed: revert-all leaves an explicit classic default; every other byte is as written.
  const expected = structuredClone(rows);
  expected.teams[0].controller = "classic";
  assert.equal(readFileSync(file, "utf8"), canonical(expected));
});
