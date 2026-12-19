// One Chat W2-2 rebuild (R1): ambiguous registries are refused at ONE boundary (whole-registry fault, Hub36 12-18).
// Ported from onechat-w2-2 test/onechat-w2-2-ambiguity.test.mjs and retargeted to 409 REGISTRY_AMBIGUOUS. Scheduler
// cases (MED1 scoped holds, scheduler 409s) belong to rebuild block B and are not here. LOW4/LOW5 (need set-project) ported in R2.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { getLocalToken } from "../server/auth.mjs";
import { hubLeadSeat } from "../server/identity.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import {
  isTeamAsleep, laneControllerOf, onClassicRestored, patchTeamsRegistryAsync, planTeamsPatch, registryIdCollisions,
  teamsRevision, validateTeamsBody, withKeepBuildingTeam,
} from "../server/teams-file.mjs";

const VS = resolve(import.meta.dirname, "..", "cli", "vs.mjs");

function setup(t, teams, extra = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), "w2-2-ambiguity-"));
  const oldHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = homeDir;
  t.after(() => { process.env.VIBESQUAD_HOME = oldHome; });
  const file = join(homeDir, "teams.json");
  writeFileSync(file, JSON.stringify({ teams, ...extra }, null, 2));
  const patch = op => patchTeamsRegistryAsync(op, homeDir);
  const registry = () => JSON.parse(readFileSync(file, "utf8"));
  const restored = [];
  t.after(onClassicRestored((f, teamId, laneId) => { if (f === file) restored.push(`${teamId}/${laneId}`); }));
  return { homeDir, file, patch, registry, restored };
}

async function apiServer(t, homeDir) {
  const api = createVibesquadMiddleware(homeDir, { homeDir, rootDir: homeDir, appendLog() {}, backend: { listAgents: async () => [] } });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const owner = { "x-vibesquad-token": getLocalToken(), "content-type": "application/json" };
  return { base, owner };
}

test("I4 validation refuses case-insensitive duplicate Squad ids and lane ids within a Squad, naming the collision", () => {
  assert.throws(() => validateTeamsBody([{ id: "site" }, { id: "SITE" }]), { code: "AMBIGUOUS_ID", message: /team site\/SITE/ });
  assert.throws(() => validateTeamsBody([{ id: "site" }, { id: "site" }]), /team site\/site/);
  assert.throws(() => validateTeamsBody([{ id: "web", lanes: [{ id: "art" }, { id: "ART" }] }]), /team web lane art\/ART/);
  // The same lane id in two Squads, and shared display names, are fine.
  assert.doesNotThrow(() => validateTeamsBody([{ id: "a", name: "X", lanes: [{ id: "art" }] }, { id: "b", name: "X", lanes: [{ id: "art" }] }]));
  assert.deepEqual(registryIdCollisions([{ id: "a", lanes: [{ id: "x" }] }, { id: "b" }]), []);
});

test("I4 HTTP PUT with a case collision is a 400 naming it and never writes", async t => {
  const { homeDir, file } = setup(t, [{ id: "site", lanes: [{ id: "art" }] }]);
  const { base, owner } = await apiServer(t, homeDir);
  const bytes = readFileSync(file, "utf8");
  const put = teams => fetch(`${base}/api/teams`, { method: "PUT", headers: owner, body: JSON.stringify({ teams, revision: teamsRevision(file) }) });
  for (const teams of [[{ id: "site" }, { id: "Site" }], [{ id: "site", lanes: [{ id: "art" }, { id: "Art" }] }]]) {
    const r = await put(teams);
    assert.equal(r.status, 400);
    assert.match(await r.text(), /duplicate id \(case-insensitive\)/);
  }
  assert.equal(readFileSync(file, "utf8"), bytes);
  const ok = await put([{ id: "site", lanes: [{ id: "art" }] }, { id: "other", lanes: [{ id: "art" }] }]);
  assert.equal(ok.status, 200);
  await ok.text();
});

// A hand-edited legacy registry: Squad `site`/`SITE` collide; `game` is clean and has a one-chat lane.
const faulted = () => [
  { id: "site", lanes: [{ id: "art", controller: "one-chat" }] },
  { id: "SITE", lanes: [{ id: "art" }] },
  { id: "game", folder: "Zz", lanes: [{ id: "lvl", controller: "one-chat" }, { id: "hub" }] },
];

test("I4 whole-registry fault: every PATCH op (any Squad, clean ones too) is 409 REGISTRY_AMBIGUOUS and writes nothing", async t => {
  const { file, patch, restored } = setup(t, faulted(), { folders: [{ name: "Zz", asleep: false }] });
  const bytes = readFileSync(file, "utf8");
  const ops = [
    { op: "setLaneController", teamId: "game", laneId: "lvl", controller: "classic" },
    { op: "setLaneController", teamId: "site", laneId: "art", controller: "classic" },
    { op: "revertAllControllers", teamId: "game" },
    { op: "revertAllControllers", teamId: "SITE" },
    { op: "setDirection", teamId: "game", direction: { autonomy: "build" } },
    { op: "setTeamFolder", teamId: "game", folder: null },
    { op: "setTeamPosture", teamId: "game", posture: "park" },
    { op: "createFolder", name: "New" },
    { op: "renameFolder", name: "Zz", newName: "Yy" },
    { op: "setFolderAsleep", name: "Zz", asleep: true },
    { op: "deleteFolder", name: "Zz" },
    { op: "noSuchOp" },
  ];
  for (const op of ops) {
    const r = await patch(op);
    assert.equal(r.status, 409, JSON.stringify(op));
    assert.equal(r.body.code, "REGISTRY_AMBIGUOUS", JSON.stringify(op));
    assert.deepEqual(r.body.collisions, ["team site/SITE"]);
    // The pure planner gives the same refusal before any other logic.
    assert.equal(planTeamsPatch(op, JSON.parse(bytes)).code, "REGISTRY_AMBIGUOUS");
  }
  assert.equal(readFileSync(file, "utf8"), bytes);
  assert.deepEqual(restored, []);
  // A lane-only collision faults the whole registry too.
  const { patch: p2 } = setup(t, [{ id: "web", lanes: [{ id: "art" }, { id: "ART" }] }, { id: "game", lanes: [{ id: "x" }] }]);
  const r2 = await p2({ op: "setLaneController", teamId: "game", laneId: "x", controller: "one-chat" });
  assert.deepEqual([r2.status, r2.body.code, r2.body.collisions], [409, "REGISTRY_AMBIGUOUS", ["team web lane art/ART"]]);
});

test("I4 whole-registry fault: reads fail closed (controller classic, no hub seat), PUT of a fixed body resumes", async t => {
  const { homeDir, file, patch, registry, restored } = setup(t, faulted(), { folders: [{ name: "Zz", asleep: true }] });
  const cfg = registry();
  for (const [team, lane] of [["site", "art"], ["SITE", "art"], ["game", "lvl"]]) {
    assert.equal(laneControllerOf(team, lane, cfg), "classic", `${team}/${lane}`);
  }
  assert.equal(hubLeadSeat({ role: "lead", team: "game", lane: "hub" }, cfg.teams), null);
  assert.equal(isTeamAsleep("game", cfg), true, "a clean Squad's own folder still reads");
  assert.equal(isTeamAsleep("site", cfg), false, "an ambiguous Squad id resolves to no row");
  // Keep-building is a write entry: refused the same way.
  let exempted = false;
  const kb = await withKeepBuildingTeam(homeDir, "game", true, () => { exempted = true; return null; });
  assert.deepEqual([kb.status, kb.body.code, exempted], [409, "REGISTRY_AMBIGUOUS", false]);

  // The owner renames one colliding id with a PUT of a fixed body; validation accepts it and the registry resumes.
  const { base, owner } = await apiServer(t, homeDir);
  const fixed = registry();
  fixed.teams[1].id = "site2";
  const put = await fetch(`${base}/api/teams`, { method: "PUT", headers: owner,
    body: JSON.stringify({ teams: fixed.teams, folders: fixed.folders, revision: teamsRevision(file) }) });
  assert.equal(put.status, 200);
  await put.text();
  assert.deepEqual(restored, [], "a faulted `before` read classic everywhere, so the fix restores nothing");
  assert.equal(laneControllerOf("game", "lvl", registry()), "one-chat");
  assert.equal(laneControllerOf("SITE", "art", registry()), "one-chat", "case-insensitive once unique");
  const r = await patch({ op: "revertAllControllers", teamId: "game" });
  assert.deepEqual([r.status, r.body.reverted], [200, ["lvl"]]);
  assert.deepEqual(restored, ["game/lvl"]);
});

test("I4 controller ops resolve Squad and lane ids case-insensitively through the resolver", async t => {
  const { patch, registry, restored } = setup(t, [{ id: "Site", lanes: [{ id: "Art", controller: "one-chat" }, { id: "web" }] }]);
  const r = await patch({ op: "setLaneController", teamId: "site", laneId: "WEB", controller: "one-chat" });
  assert.equal(r.status, 200);
  assert.equal(registry().teams[0].lanes[1].controller, "one-chat");
  assert.equal((await patch({ op: "setLaneController", teamId: "site", laneId: "nope", controller: "one-chat" })).status, 404);
  const rev = await patch({ op: "revertAllControllers", teamId: "SITE" });
  assert.deepEqual([rev.status, rev.body.teamId, rev.body.reverted], [200, "Site", ["Art", "web"]]);
  assert.deepEqual(restored, ["Site/Art", "Site/web"]);
  assert.equal((await patch({ op: "setDirection", teamId: "SITE", direction: { autonomy: "build" } })).status, 200);
  assert.equal(registry().teams[0].direction.autonomy, "build");
});

test("I4 CLI: a cwd path match keeps its Squad id; another Squad's id equal to its display name never wins", t => {
  const dir = mkdtempSync(join(tmpdir(), "w2-2-med3-"));
  const teams = join(dir, "teams.json");
  writeFileSync(teams, JSON.stringify({ teams: [
    { id: "beta", name: "Beta", paths: ["betadir"], lanes: [{ id: "b1" }] },
    { id: "alpha", name: "beta", paths: ["alphadir"], lanes: [{ id: "a1" }] },
  ] }));
  const cwd = join(dir, "alphadir");
  mkdirSync(cwd);
  const env = { ...process.env, VIBESQUAD_TEAMS_FILE: teams, VIBESQUAD_HOME: join(dir, "home") };
  for (const k of ["VS_TEAM", "VS_LANE", "VS_AGENT_ID", "PASEO_AGENT_ID", "VS_ROLE", "VS_AGENT_TOKEN"]) delete env[k];
  // TEAM_DEFS loads at import, so resolve in a child that sees this registry; no flags/env = the cwd default.
  const code = `const m = await import(${JSON.stringify(pathToFileURL(VS).href)});
    const id = m.resolveIdentity({}); process.stdout.write(JSON.stringify({ team: id.team.id, lane: id.lane }));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd, env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { team: "alpha", lane: "a1" });
});

test("I4 malformed revision strings are 400; null 400; a well-formed stale revision 409", async t => {
  const { file, patch } = setup(t, [{ id: "site", lanes: [{ id: "art" }] }]);
  const bytes = readFileSync(file, "utf8");
  const op = { op: "setLaneController", teamId: "site", laneId: "art", controller: "one-chat" };
  for (const revision of ["stale", "abc", "g".repeat(40), "A".repeat(40), "0".repeat(39), "0".repeat(41), ` ${"0".repeat(40)}`, null, 0, ""]) {
    const r = await patch({ ...op, revision });
    assert.equal(r.status, 400, JSON.stringify(revision));
  }
  assert.equal((await patch({ ...op, revision: "0".repeat(40) })).status, 409);
  assert.equal(readFileSync(file, "utf8"), bytes);
  assert.equal((await patch({ ...op, revision: teamsRevision(file) })).status, 200);
});

test("I9 (LOW4): revert-all `reverted` lists exactly the lanes whose effective controller went one-chat -> classic", async t => {
  const { patch, restored } = setup(t, [{ id: "site", controller: "one-chat", lanes: [
    { id: "art" }, { id: "web", controller: "classic" }, { id: "ui", controller: "one-chat" }, { id: "fx", controller: "classic" },
  ] }]);
  const r = await patch({ op: "revertAllControllers", teamId: "site" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.reverted, ["art", "ui"], "web/fx were classic before: not reverted");
  assert.deepEqual(r.body.cleared, ["web", "ui", "fx"]);
  assert.deepEqual(restored, ["site/art", "site/ui"]);
  // A team-classic Squad with only classic overrides: cleared, nothing reverted.
  const { patch: p2, restored: r2 } = setup(t, [{ id: "s2", lanes: [{ id: "a", controller: "classic" }] }]);
  const again = await p2({ op: "revertAllControllers", teamId: "s2" });
  assert.deepEqual([again.body.reverted, again.body.cleared, r2], [[], ["a"], []]);
});

test("I5 (LOW5): a controller PATCH keeps every untouched row byte-for-byte (positional, legacy un-normalized direction)", async t => {
  const legacy = { id: "legacy", direction: { releaseFreeze: { commit: "abc", at: "2026-12-01T00:00:00Z", release: " v1 " } }, lanes: [{ id: "x" }] };
  const { patch, registry } = setup(t, [{ id: "site", lanes: [{ id: "art" }] }, legacy,
    { id: "tail", direction: { releaseFreeze: { commit: "def", at: "2026-12-01T00:00:00Z", release: " v2 " } } }]);
  const before = registry().teams;
  const r = await patch({ op: "setProjectController", teamId: "site", controller: "one-chat" });
  assert.equal(r.status, 200);
  const after = registry().teams;
  assert.deepEqual(after.slice(1), before.slice(1));
  assert.equal(after[1].direction.releaseFreeze.release, " v1 ");
  assert.equal(after[2].direction.releaseFreeze.release, " v2 ");
  // setDirection on the tail row normalizes only the row it supplies.
  await patch({ op: "setDirection", teamId: "tail", direction: { releaseFreeze: { commit: "def", at: "2026-12-01T00:00:00Z", release: " v3 " } } });
  assert.equal(registry().teams[1].direction.releaseFreeze.release, " v1 ");
  assert.equal(registry().teams[2].direction.releaseFreeze.release, "v3");
});
