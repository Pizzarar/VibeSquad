import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";

const home = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "vs-versions-api-"));
process.env.VIBESQUAD_HOME = home;
process.env.VIBESQUAD_TEAMS_FILE = join(home, "teams.json");
for (const key of ["VS_AGENT_ID", "VS_AGENT_TOKEN", "PASEO_AGENT_ID", "VS_TEAM", "VS_LANE", "VS_ROLE", "VIBESQUAD_IGNORE_HOME_TEAMS"]) {
  delete process.env[key];
}
writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [
  { id: "game", name: "Game", paths: [], lanes: [] },
  { id: "other", name: "Other", paths: [], lanes: [] },
  { id: "cli", name: "CLI", paths: [basename(home)], lanes: [] },
] }));

const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
const { createPairCode, redeemPairCode, getLocalToken } = await import("../server/auth.mjs");
const owner = { "x-vibesquad-token": getLocalToken() };
const agent = id => ({ "x-vs-agent-id": id, "x-vs-agent-token": "token-" + id });
const verifyAgent = async ({ id, token }) => {
  if (token !== "token-" + id) return null;
  return { id, team: id === "other" ? "other" : "game", role: id === "other" ? "lead" : id };
};
const api = createVibesquadMiddleware(home, { verifyAgent });
const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = server.address().port;
after(async () => {
  await new Promise(done => server.close(done));
  rmSync(home, { recursive: true, force: true });
});

async function device(scope) {
  const pair = await redeemPairCode({ rawCode: createPairCode(60000, null, scope) });
  assert.equal(pair.state, "paired");
  return { authorization: "Bearer " + pair.token };
}

async function request(headers, route, body, status = 200) {
  const url = "http://127.0.0.1:" + port + "/__vibesquad/versions" + route;
  const response = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.equal(response.status, status, route + " " + JSON.stringify(data));
  if (status === 200) assert.equal(data.ok, true);
  return data;
}

const project = "game";
const commit = "Abcdef0";
const versionId = "pv_build1";
const build = { project, commit, versionId };
const ref = "plan:one";
const sessionWrites = [
  ["/session/pin", { project, versionId }],
  ["/session/played", { project, versionId }],
  ["/session/unpin", { project }],
  ["/prune", { project, keepUnprotected: 0, apply: true }],
];

test("loopback guests, restricted devices, workers and other Squads cannot use any route", async () => {
  const tester = await device({ role: "bug-tester", allowedTeams: [project] });
  const playtest = await device({ role: "owner-playtest" });
  const routes = [
    ["?project=game"], ["/session?project=game"], ["", build],
    ["/" + versionId + "/protect", { project, ref }], ["/" + versionId + "/unprotect", { project, ref }],
    ["/prune", { project }], ...sessionWrites,
  ];
  const lead = agent("lead");
  for (const headers of [{}, tester, playtest, agent("worker"), agent("other"), { ...lead, ...tester },
    { ...lead, ...playtest }, { ...lead, "x-vs-agent-token": "bad" }]) {
    for (const [route, body] of routes) await request(headers, route, body, 403);
  }
  assert.equal(existsSync(join(home, "playable-versions")), false);
});

test("owner can register, pin, play, unpin, protect and apply a preview", async () => {
  const input = { ...build, createdBy: "owner", meta: { stage: 1 }, runnablePath: join(home, "build") };
  const { version } = await request(owner, "", input);
  assert.equal(version.kind, "ref");
  assert.equal(version.createdBy, "owner");
  assert.deepEqual(version.meta, input.meta);
  assert.equal(version.runnablePath, input.runnablePath);
  const pairedOwner = await device({ role: "owner" });
  const pin = await request(pairedOwner, "/session/pin", { project, versionId });
  assert.equal(pin.session.pinnedVersionId, versionId);
  const next = (await request(owner, "", { project, commit, kind: "artifact" })).version.versionId;
  const history = await request(owner, "?project=game");
  assert.deepEqual(history.versions.map(v => v.versionId), [next, versionId]);
  assert.deepEqual(history.session.incomingVersionIds, [next]);
  assert.deepEqual((await request(owner, "/session?project=game")).session, history.session);
  assert.equal((await request(owner, "/session/played", { project, versionId })).session.lastPlayedVersionId, versionId);
  assert.equal((await request(owner, "/session/unpin", { project })).session.pinnedVersionId, null);
  const prune = { project, keepUnprotected: 0 };
  await request(owner, "/" + next + "/protect", { project, ref });
  assert.deepEqual((await request(owner, "/prune", prune)).keptProtected, [next, versionId]);
  await request(owner, "/" + next + "/unprotect", { project, ref });
  const preview = await request(owner, "/prune", prune);
  assert.deepEqual(preview.pruned, [next]);
  assert.equal(preview.applied, false);
  assert.deepEqual(await request(owner, "/prune", { ...prune, apply: true }), { ...preview, applied: true });
  assert.equal((await request(owner, "/session/pin", { project, versionId: next }, 409)).code, "VERSION_NOT_READY");
});

for (const role of ["lead", "brainstorm"]) {
  test(role + " can manage its own builds but cannot alter judging or apply pruning", async () => {
    const headers = agent(role);
    const secretPath = join(home, "private");
    const saved = await request(owner, "", { project, commit, runnablePath: secretPath, launchScript: secretPath });
    const history = await request(headers, "?project=game");
    assert.equal(history.project, project);
    const visible = history.versions.find(v => v.versionId === saved.version.versionId);
    assert.equal(visible.runnablePath, undefined);
    assert.equal(visible.launchScript, undefined);
    assert.deepEqual((await request(headers, "/session?project=game")).session, history.session);
    const { version } = await request(headers, "", { project, commit, createdBy: "owner" });
    assert.equal(version.createdBy, role);
    const route = "/" + version.versionId;
    assert.deepEqual((await request(headers, route + "/protect", { project, ref })).version.protectedBy, [ref]);
    assert.deepEqual((await request(headers, route + "/unprotect", { project, ref })).version.protectedBy, []);
    const preview = await request(headers, "/prune", { project, keepUnprotected: 0 });
    assert.equal(preview.applied, false);
    assert.ok(preview.pruned.includes(version.versionId));
    for (const [path, body] of sessionWrites) {
      await request(headers, path, body, 403);
      await request({ ...owner, ...headers }, path, body, 403);
    }
    await request(headers, "/prune", { project, apply: "true" }, 400);
    assert.deepEqual((await request(headers, "/session?project=game")).session, history.session);
  });
}

test("validation errors, unknown versions and duplicate ids have distinct HTTP statuses", async () => {
  for (const [route, body] of [
    ["?project=../bad"], ["/session"], ["", { project, commit: "bad" }],
    ["/session/pin", { project }], ["/bad/unprotect", { project, ref }],
    ["/" + versionId + "/protect", { project, ref: "" }],
    ["/prune", { project, keepUnprotected: -1 }], ["/prune", { project, apply: 1 }],
  ]) {
    assert.match((await request(owner, route, body, 400)).code, /^INVALID_/);
  }
  assert.equal((await request(owner, "/session/played", { project, versionId: "pv_absent" }, 404)).code, "VERSION_NOT_FOUND");
  const duplicate = { ...build, versionId: "pv_duplicate" };
  await request(owner, "", duplicate);
  assert.equal((await request(owner, "", duplicate, 409)).code, "DUPLICATE_VERSION_ID");
});

const cli = resolve(import.meta.dirname, "../cli/vs.mjs");
async function vs(args, extra = {}) {
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "version", ...args, "--json"], {
    cwd: home, env: { ...process.env, VIBESQUAD_PORT: String(port), ...extra },
  });
  return JSON.parse(stdout);
}

test("CLI uses the verified caller and keeps incoming builds separate through preview and apply", async () => {
  const first = await vs(["register", "--project", "cli", "--commit", commit, "--branch", "main", "--kind", "worktree",
    "--label", "First", "--path", "build/one", "--launch-script", "start", "--id", versionId]);
  assert.equal(first.version.versionId, versionId);
  assert.equal(first.version.kind, "worktree");
  assert.equal(first.version.label, "First");
  assert.equal(first.version.branch, "main");
  assert.equal(first.version.runnablePath, "build/one");
  assert.equal(first.version.launchScript, "start");
  assert.equal((await vs(["pin", versionId])).session.pinnedVersionId, versionId);
  const next = (await vs(["register", "--commit", commit])).version.versionId;
  const { session } = await vs(["session"]);
  assert.equal(session.pinnedVersionId, versionId);
  assert.deepEqual(session.incomingVersionIds, [next]);
  await vs(["protect", next, "--ref", ref]);
  assert.deepEqual((await vs(["prune", "--keep", "0"])).keptProtected, [next, versionId]);
  await vs(["unprotect", next, ref]);
  const dry = await vs(["prune", "--keep", "0"]);
  assert.equal(dry.applied, false);
  assert.deepEqual(dry.pruned, [next]);
  assert.equal((await vs(["list"])).versions[0].status, "ready");
  assert.deepEqual(await vs(["prune", "--keep", "0", "--apply"]), { ...dry, applied: true });
  assert.equal((await vs(["list"])).versions[0].status, "pruned");
  assert.equal((await vs(["played", versionId])).session.lastPlayedVersionId, versionId);
  assert.equal((await vs(["unpin"])).session.pinnedVersionId, null);
  await assert.rejects(vs(["pin", versionId, "--project", "game"], { VS_AGENT_ID: "lead", VS_AGENT_TOKEN: "token-lead" }), /403/);
  await assert.rejects(vs(["prune", "--keep", "0", "--apply=false"]), /without a value/);
});

test("C1 H3: a request-supplied artifactHash is dropped; the digest is derived from artifact bytes", async () => {
  const { version } = await request(owner, "", { project: "forged", commit, kind: "artifact", artifactHash: "1".repeat(64) });
  assert.equal(version.artifactHash, null);
  const ref = await request(owner, "", { project: "forged", commit, artifactHash: "2".repeat(64) });
  assert.equal(ref.version.artifactHash, null);
});
