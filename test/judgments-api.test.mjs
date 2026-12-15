import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";

const home = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "vs-judgments-api-"));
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

async function request(headers, route, body, status = 200, method = body === undefined ? "GET" : "POST") {
  return apiRequest(headers, "/judgments" + route, body, status, method);
}

async function apiRequest(headers, route, body, status, method) {
  const url = "http://127.0.0.1:" + port + "/__vibesquad" + route;
  const response = await fetch(url, {
    method,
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
const { registerVersion, pruneVersions } = await import("../server/playable-versions.mjs");
const objectRef = "scene:one";
const record = { project, objectRef, versionId, kind: "keep" };
const list = "?project=game";
const summary = "/summary?project=game&objectRef=scene:one";

test("guests, restricted devices and other Squads cannot use any judgment route", async () => {
  const tester = await device({ role: "bug-tester", allowedTeams: [project] });
  const playtest = await device({ role: "owner-playtest" });
  const lead = agent("lead");
  const routes = [
    [list], [summary], ["", record],
    ["/jdg_absent/revoke", { project }], ["/jdg_absent/scope", { project, scope: "broad" }],
  ];
  for (const headers of [{}, tester, playtest, agent("other"), { ...lead, ...tester },
    { ...lead, ...playtest }, { ...lead, "x-vs-agent-token": "bad" }]) {
    for (const [route, body] of routes) await request(headers, route, body, 403);
  }
  assert.equal(existsSync(join(home, "playable-versions")), false);
});

test("owner manages judgments while every same-Squad role has read-only access", async () => {
  await registerVersion({ project, commit, versionId, kind: "ref" });
  const { judgment } = await request(owner, "", record);
  assert.equal(judgment.createdBy, "owner");
  assert.equal(judgment.scope, "local");
  const path = "/" + judgment.judgmentId;
  for (const role of ["lead", "brainstorm", "worker"]) {
    const headers = agent(role);
    assert.deepEqual(await request(headers, "?project=GAME"), { ok: true, project, judgments: [judgment] });
    assert.deepEqual(await request(headers, summary), {
      ok: true, project, objectRef, active: { keep: judgment, prefer: null, protect: null }, rejections: [], history: [judgment],
    });
    for (const [route, body] of [["", record], [path + "/revoke", { project }], [path + "/scope", { project, scope: "broad" }]]) {
      for (const caller of [headers, { ...owner, ...headers }]) {
        assert.match((await request(caller, route, body, 403)).error, /owner-only/);
      }
    }
  }
  const paired = await device({ role: "owner" });
  const broad = await request(paired, path.replace("j", "%6A") + "/scope", { project, scope: "broad" });
  assert.deepEqual(broad.judgment, { ...judgment, scope: "broad" });
  const revoked = (await request(owner, path + "/revoke", { project })).judgment;
  assert.equal(revoked.status, "revoked");
  const input = { ...record, kind: "prefer", createdBy: "owner-1", meta: { stage: 1 }, note: "first", preferredOver: ["pv_older1"] };
  const preferred = (await request(owner, "", input)).judgment;
  assert.deepEqual(preferred, { ...preferred, ...input });
  const result = await request(owner, summary);
  assert.deepEqual(result.history, [preferred, revoked]);
  assert.deepEqual(result.active, { keep: null, prefer: preferred, protect: null });
  assert.deepEqual((await request(owner, list + "&objectRef=scene:one&versionId=pv_build1&kind=keep&status=revoked")).judgments, [revoked]);
  for (const filter of ["objectRef=scene:two", "versionId=pv_absent", "kind=protect", "status=superseded"]) {
    assert.deepEqual((await request(owner, list + "&" + filter)).judgments, []);
  }
  for (const action of ["scope", "revoke"]) {
    const body = action === "scope" ? { project, scope: "local" } : { project };
    assert.equal((await request(owner, path + "/" + action, body, 409)).code, "JUDGMENT_NOT_ACTIVE");
    assert.equal((await request(owner, "/jdg_absent/" + action, body, 404)).code, "JUDGMENT_NOT_FOUND");
  }
});

test("same-Squad agents can manage plan refs but cannot add or remove judgment refs on versions", async () => {
  const { versionId } = await registerVersion({ project, commit, kind: "ref" });
  const { judgment } = await request(owner, "", { ...record, objectRef: "scene:protected", versionId, kind: "protect" });
  const reserved = "judgment:" + judgment.judgmentId;
  const change = (headers, action, ref, status = 200) =>
    apiRequest(headers, "/versions/" + versionId + "/" + action, { project, ref }, status, "POST");

  for (const role of ["lead", "brainstorm"]) {
    const headers = agent(role);
    for (const action of ["protect", "unprotect"]) {
      for (const ref of [reserved, "  judgment:another "]) {
        const denied = await change(headers, action, ref, 403);
        assert.match(denied.error, /only the owner can manage judgment protection refs/);
      }
    }
    assert.deepEqual((await change(headers, "protect", "plan:one")).version.protectedBy, [reserved, "plan:one"]);
    assert.deepEqual((await change(headers, "unprotect", "plan:one")).version.protectedBy, [reserved]);
  }
  await change(owner, "protect", "judgment:another");
  assert.deepEqual((await change(owner, "unprotect", "judgment:another")).version.protectedBy, [reserved]);
});

test("invalid inputs, unknown routes, unsupported methods and unavailable versions", async () => {
  for (const [route, body] of [
    [""], ["?project=../bad"], ["/summary?objectRef=scene:one"], ["/summary?project=game"],
    ["/summary?project=game&objectRef=bad"], [list + "&objectRef="], [list + "&versionId=bad"],
    [list + "&kind=bad"], [list + "&status=bad"], [list + "&project=other"], [list + "&typo=value"],
    ["", { ...record, project: "" }], ["", { ...record, kind: "bad" }], ["", { ...record, scope: "broad" }],
    ["", { ...record, preferredOver: "bad" }], ["/bad/revoke", { project }], ["/%ZZ/scope", { project }],
    ["/jdg_absent/scope", { project, scope: "bad" }], ["/jdg_absent/revoke", {}],
  ]) {
    assert.match((await request(owner, route, body, 400)).code, /^INVALID_/);
  }
  await request(owner, "/unknown", undefined, 404);
  await request(owner, "/jdg_absent/edit", { project }, 404);
  await request(owner, "/summary", record, 405);
  await request(owner, "/jdg_absent/revoke", undefined, 405);
  await request(owner, "", record, 405, "PUT");
  const input = { ...record, project: "unavailable" };
  assert.equal((await request(owner, "", input, 404)).code, "VERSION_NOT_FOUND");
  await registerVersion({ project: input.project, versionId, commit, kind: "ref" });
  await pruneVersions(input.project, { keepUnprotected: 0, apply: true });
  assert.equal((await request(owner, "", input, 409)).code, "VERSION_NOT_READY");
});

const cli = resolve(import.meta.dirname, "../cli/vs.mjs");
async function vs(args, extra = {}) {
  const { stdout } = await promisify(execFile)(process.execPath, [cli, ...args, "--json"], {
    cwd: home, env: { ...process.env, VIBESQUAD_PORT: String(port), ...extra },
  });
  return JSON.parse(stdout);
}

test("CLI protection survives pruning until revoked and remains in history", async () => {
  await vs(["version", "register", "--project", "cli", "--commit", commit, "--id", versionId]);
  const ref = "scene:one & two";
  const { judgment } = await vs(["judgment", "record", "--object", ref, "--version", versionId, "--kind", "protect", "--note", "keep this"]);
  assert.equal(judgment.note, "keep this");
  const id = judgment.judgmentId;
  const prune = ["version", "prune", "--keep", "0", "--apply"];
  assert.deepEqual((await vs(prune)).keptProtected, [versionId]);
  await vs(["judgment", "scope", id, "broad"]);
  assert.equal((await vs(["judgment", "summary", ref])).active.protect.scope, "broad");
  assert.equal((await vs(["judgment", "scope", id, "--scope", "local"])).judgment.scope, "local");
  const { judgment: revoked } = await vs(["judgment", "revoke", id]);
  assert.deepEqual((await vs(prune)).pruned, [versionId]);
  const filters = ["--object", ref, "--version", versionId, "--kind", "protect", "--status", "revoked"];
  assert.deepEqual((await vs(["judgment", "list", ...filters])).judgments, [revoked]);
  assert.equal((await vs(["judgment", "summary", "--object", ref])).active.protect, null);
});

test("CLI sends preferences, project overrides and verified agent credentials", async () => {
  const args = ["--project", "game"];
  const build = await vs(["version", "register", "--commit", commit, ...args]);
  const input = ["judgment", "record", "--object", "level:2", "--version", build.version.versionId,
    "--kind", "prefer", "--preferred-over", "pv_older1,pv_older2", ...args];
  const { judgment } = await vs(input);
  assert.deepEqual(judgment.preferredOver, ["pv_older1", "pv_older2"]);
  const credentials = { VS_AGENT_ID: "worker", VS_AGENT_TOKEN: "token-worker" };
  assert.deepEqual((await vs(["judgment", "list", "--object", "level:2", ...args], credentials)).judgments, [judgment]);
  await assert.rejects(vs(input, credentials), /403/);
});
