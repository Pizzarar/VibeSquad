import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = mkdtempSync(join(tmpdir(), "vs-proposals-auth-"));
mkdirSync(join(root, ".git"));
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
process.env.VIBESQUAD_TEAMS_FILE = join(root, "teams.json");
writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({ teams: [
  { id: "alpha", name: "Alpha", paths: [], lanes: [{ id: "ui", aliases: ["design"] }] },
] }));
const {
  authorizeProposalBuild, revokeProposalBuild, proposalBuildAuthState, summarizeLaneProposalStage,
  readLaneProposals, upsertProposal, upsertComparison, upsertAssumption, upsertDissent,
} = await import("../server/proposals.mjs");
const owner = { kind: "owner", id: "owner" };
const agent = { kind: "agent", id: "buddy", role: "brainstorm" };
const patch = { id: "menu", title: "Menu", promise: {
  kind: "explore", curiosity: "Can the menu be simpler?", experiment: "Compare two layouts", spendingLimit: { maxUnits: 1 },
} };
const input = { proposalId: patch.id, revision: 1 };
const seed = (lane, status = "open") => upsertProposal("alpha", lane, { ...patch, status }, owner, root);
const grant = (lane, data = input) => authorizeProposalBuild("alpha", lane, data, owner, root);
const revoke = (lane, data = input) => revokeProposalBuild("alpha", lane, data, owner, root);
const read = (lane) => readLaneProposals("alpha", lane, root);

test("owner authorization, revocation and reauthorization preserve content revision", () => {
  const lane = "lifecycle";
  assert.equal(proposalBuildAuthState(), "none");
  assert.equal(summarizeLaneProposalStage(), "captured");
  assert.equal(summarizeLaneProposalStage(null, { hasSpec: true }), "exploring");
  assert.equal(summarizeLaneProposalStage(seed(lane, "accepted").doc), "exploring");
  assert.throws(() => revoke(lane), { statusCode: 409, code: "PROPOSAL_NOT_AUTHORIZED" });
  const saved = grant(lane, { ...input, note: "  Go  " });
  assert.equal(saved.authorizationState, "authorized");
  assert.equal(saved.doc.updatedAt, saved.proposal.updatedAt);
  assert.deepEqual(saved.proposal.buildAuthorization, {
    revision: 1, authorizedBy: owner, authorizedAt: saved.doc.updatedAt, note: "Go",
  });
  const stopped = revoke(lane);
  assert.equal(stopped.authorizationState, "revoked");
  assert.deepEqual(stopped.proposal.buildAuthorization, {
    ...saved.proposal.buildAuthorization, revokedBy: owner, revokedAt: stopped.doc.updatedAt,
  });
  assert.throws(() => revoke(lane), { statusCode: 409, code: "PROPOSAL_NOT_AUTHORIZED" });
  const fresh = grant(lane);
  assert.equal(fresh.authorizationState, "authorized");
  assert.equal(fresh.proposal.revision, 1);
  assert.deepEqual(fresh.proposal.buildAuthorization, { revision: 1, authorizedBy: owner, authorizedAt: fresh.doc.updatedAt });
  assert.equal(revoke(lane, { ...input, note: "  Hold " }).proposal.buildAuthorization.note, "Hold");
  const edited = seed(lane);
  assert.equal(proposalBuildAuthState(edited.proposal), "revoked");
});

test("only owner actions can write authorization and invalid input leaves it unchanged", () => {
  const lane = "protected";
  const tamper = (buildAuthorization) => upsertProposal("alpha", lane, { ...patch, buildAuthorization }, owner, root);
  assert.throws(() => tamper({}), { statusCode: 400, code: "PROPOSAL_AUTH_PROTECTED" });
  for (const change of [authorizeProposalBuild, revokeProposalBuild]) {
    assert.throws(() => change("alpha", lane, input, agent, root), { statusCode: 403, code: "PROPOSAL_OWNER_ONLY" });
    assert.throws(() => change("alpha", lane, input, owner, root), { statusCode: 404, code: "PROPOSAL_NOT_FOUND" });
  }
  seed(lane);
  const { doc } = grant(lane);
  for (const value of [null, {}, doc.proposals[0].buildAuthorization]) assert.throws(() => tamper(value), { statusCode: 400 });
  for (const revision of [undefined, "1", 1.1, 2 ** 53]) assert.throws(() => grant(lane, { ...input, revision }), { statusCode: 400 });
  for (const change of [grant, revoke]) {
    for (const note of [null, 2, "x".repeat(1001)]) assert.throws(() => change(lane, { ...input, note }), { statusCode: 400 });
  }
  assert.deepEqual(read(lane), doc);
});

test("invalid stored authorizations fail closed on reads and writes", () => {
  const lane = "malformed";
  seed(lane);
  const { doc, proposal } = grant(lane);
  const valid = proposal.buildAuthorization;
  const file = join(root, "docs", "lanes", lane, "PROPOSALS.json");
  for (const invalid of [
    { revision: 0 }, { revision: 2 }, { revision: 1.5 }, { authorizedBy: agent }, { authorizedBy: { ...owner, id: " " } },
    { authorizedAt: "2026-02-30T00:00:00Z" }, { authorizedAt: "2026-01-01T00:00:00+01:00" },
    { note: 42 }, { note: "x".repeat(1001) }, { revokedAt: valid.authorizedAt }, { revokedBy: owner },
    { revokedBy: agent, revokedAt: valid.authorizedAt }, { revokedBy: owner, revokedAt: "today" },
  ]) {
    doc.proposals[0].buildAuthorization = { ...valid, ...invalid };
    writeFileSync(file, JSON.stringify(doc));
    assert.equal(read(lane).unreadable, true);
    assert.throws(() => grant(lane), { code: "PROPOSALS_UNREADABLE" });
  }
});

for (const [name, edit, fields] of [
  ["proposal", upsertProposal, { id: patch.id, summary: "Changed" }],
  ["comparison", upsertComparison, { label: "Menu", today: "Two", proposed: "One" }],
  ["assumption", upsertAssumption, { text: "Faster" }],
  ["dissent", upsertDissent, { position: "Keep it", rationale: "Familiar" }],
]) {
  test(`${name} edits stale the authorized revision and prevent replay`, () => {
    seed(name);
    assert.equal(summarizeLaneProposalStage(grant(name).doc), "authorized");
    edit("alpha", name, ...(edit === upsertProposal ? [] : [patch.id]), fields, agent, root);
    const doc = read(name);
    assert.equal(doc.proposals[0].revision, 2);
    assert.equal(proposalBuildAuthState(doc.proposals[0]), "stale");
    assert.equal(summarizeLaneProposalStage(doc), "exploring");
    assert.throws(() => grant(name), { statusCode: 409, code: "PROPOSAL_REVISION_MISMATCH" });
    assert.equal(revoke(name).authorizationState, "revoked");
  });
}

test("rejected and superseded records cannot grant or contribute authorization", () => {
  seed("active");
  const active = grant("active").proposal;
  for (const status of ["rejected", "superseded"]) {
    seed(status, status);
    assert.throws(() => grant(status), { statusCode: 409, code: "PROPOSAL_AUTH_FORBIDDEN_STATUS" });
    const blocked = { ...active, status };
    assert.equal(summarizeLaneProposalStage({ proposals: [blocked] }), "exploring");
    assert.equal(summarizeLaneProposalStage({ proposals: [blocked, active] }), "authorized");
  }
});

const { createPairCode, getLocalToken, redeemPairCode } = await import("../server/auth.mjs");
const { createVibesquadMiddleware, agentWriteAllowed, testerRouteAllowed, handleProposals } =
  await import("../server/vibesquad-api.mjs");
const middleware = createVibesquadMiddleware(root, {
  verifyAgent: async ({ id, token }) => token === "good" ? { id, team: "alpha", lane: "ui", role: id } : null,
});
const server = http.createServer((req, res) => middleware(req, res, () => res.writeHead(404).end()));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => new Promise((resolve) => server.close(resolve)));
const route = "/__vibesquad/proposals";
const base = `http://127.0.0.1:${server.address().port}${route}`;
const headers = { "x-vibesquad-token": getLocalToken() };
const scope = { team: "alpha", lane: "design" };
const callerHeaders = (id) => ({ "x-vs-agent-id": id, "x-vs-agent-token": "good" });

async function request(path, status, body, caller = headers) {
  const res = await fetch(base + path, {
    method: body ? "POST" : "GET", headers: { ...caller, "content-type": "application/json" },
    body: body && JSON.stringify({ ...scope, ...body }),
  });
  const result = await res.json();
  assert.equal(res.status, status, JSON.stringify(result).slice(0, 300));
  if (status === 200) assert.equal(result.ok, true);
  return result;
}

test("middleware and handler independently deny non-owner authorization writes", async () => {
  const paired = await redeemPairCode({ rawCode: createPairCode(undefined, null, { role: "bug-tester", allowedTeams: ["alpha"] }) });
  assert.equal(paired.state, "paired");
  for (const action of ["authorize", "revoke-authorization"]) {
    const path = "/" + action;
    assert.equal(agentWriteAllowed(route + path), false);
    assert.equal(testerRouteAllowed("POST", route + path), false);
    for (const role of ["brainstorm", "lead", "worker", "tester"]) {
      const tester = role === "tester";
      const caller = tester ? { kind: "tester" } : { ...agent, role, lane: "ui" };
      await request(path, 403, { ...input, actor: owner }, tester ? { authorization: `Bearer ${paired.token}` } : callerHeaders(role));
      const res = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
      await handleProposals({ method: "POST", url: route + path }, res, caller, root, action);
      assert.equal(res.statusCode, 403);
      assert.equal(res.body.code, "PROPOSAL_OWNER_ONLY");
    }
    await request(path, 405);
    await request(path, 404, input);
    await request("", 400, { ...input, action }, callerHeaders("lead"));
  }
});

test("GET stage considers nonblank SPEC.md even without proposals", async () => {
  const dir = join(root, "docs", "lanes", "spec");
  mkdirSync(dir, { recursive: true });
  for (const [content, stage] of [[null, "captured"], [" \n", "captured"], ["# Goal", "exploring"]]) {
    if (content !== null) writeFileSync(join(dir, "SPEC.md"), content);
    assert.equal((await request("?team=alpha&lane=spec", 200)).stage, stage);
  }
});

test("owner API reports a conflict for excluded proposal statuses", async () => {
  for (const status of ["rejected", "superseded"]) {
    const lane = "api-" + status;
    seed(lane, status);
    const result = await request("/authorize", 409, { ...input, lane });
    assert.equal(result.code, "PROPOSAL_AUTH_FORBIDDEN_STATUS");
  }
});

test("owner routes bind revision, project state, and audit only successful actions", async () => {
  seed("ui");
  assert.equal((await request("?lane=ui", 200, undefined, callerHeaders("lead"))).stage, "exploring");
  await request("/authorize", 400, { proposalId: patch.id });
  await request("/revoke-authorization", 409, input);
  assert.equal((await request("/authorize", 409, { ...input, revision: 2 })).code, "PROPOSAL_REVISION_MISMATCH");
  const grantResult = await request("/authorize", 200, { ...input, authorizedBy: agent, note: "  OK  " });
  assert.equal(grantResult.authorizationState, "authorized");
  assert.equal(grantResult.proposal.authorizationState, "authorized");
  assert.equal(grantResult.stage, "authorized");
  assert.deepEqual(grantResult.proposal.buildAuthorization.authorizedBy, owner);
  assert.equal(grantResult.proposal.buildAuthorization.note, "OK");
  assert.deepEqual(grantResult.doc, read("ui"));
  assert.equal("authorizationState" in read("ui").proposals[0], false);
  const list = await request("?lane=ui", 200, undefined, callerHeaders("brainstorm"));
  assert.equal(list.stage, "authorized");
  assert.deepEqual(list.proposals, [grantResult.proposal]);
  const stopped = await request("/revoke-authorization", 200, { proposalId: patch.id, note: "Hold" });
  assert.equal(stopped.stage, "exploring");
  assert.equal(stopped.authorizationState, "revoked");
  assert.equal(stopped.proposal.revision, 1);
  assert.deepEqual((await request("?lane=ui&id=menu", 200)).proposal, stopped.proposal);
  assert.equal((await request("/authorize", 200, input)).stage, "authorized");
  const log = readFileSync(join(process.env.VIBESQUAD_HOME, "teams", "alpha", "log.jsonl"), "utf8");
  const entries = log.trim().split("\n").map(JSON.parse).filter((entry) => entry.refs.includes("proposal:menu"));
  assert.deepEqual(entries.map((entry) => entry.text), ["authorize", "revoke-authorization", "authorize"]
    .map((action) => `Proposal menu ${action} revision 1 in ui`));
  for (const entry of entries) {
    assert.equal(entry.type, "you");
    assert.equal(entry.lane, "ui");
  }
  await request("", 400, { action: "upsert-proposal", patch: { ...patch, buildAuthorization: null } }, callerHeaders("lead"));
  await request("", 200, { action: "upsert-proposal", patch }, callerHeaders("lead"));
  const stale = await request("?lane=ui&id=menu", 200);
  assert.equal(stale.stage, "exploring");
  assert.equal(stale.proposal.authorizationState, "stale");
  assert.equal((await request("/authorize", 409, input)).code, "PROPOSAL_REVISION_MISMATCH");
});

test("CLI auth-status reports lane and single proposal, never mutates authorization", async () => {
  const lane = "cli";
  seed(lane);
  const { doc } = grant(lane, { ...input, note: "Proceed" });
  const cli = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));
  const run = (...args) => promisify(execFile)(process.execPath, [cli, "proposal", ...args, "--lane", lane, "--team", "alpha"], {
    cwd: root, env: { ...process.env, VIBESQUAD_PORT: String(server.address().port) }, timeout: 10000,
  });
  const { stdout } = await run("auth-status");
  assert.match(stdout, /stage authorized/);
  assert.match(stdout, /menu .*revision 1.*authorized/);
  assert.match(stdout, /Authorized revision 1 by owner .* ET/);
  assert.match(stdout, /Proceed/);
  const json = JSON.parse((await run("auth-status", "menu", "--json")).stdout);
  assert.equal(json.stage, "authorized");
  assert.equal(json.proposal.authorizationState, "authorized");
  assert.deepEqual(json.proposal.buildAuthorization, doc.proposals[0].buildAuthorization);
  await assert.rejects(run("authorize", "menu"), /usage: vs proposal/);
  assert.deepEqual(read(lane), doc);
  const stopped = revoke(lane);
  assert.match((await run("auth-status", "menu")).stdout, /stage exploring[\s\S]*revoked[\s\S]*Revoked by owner/);
  const list = JSON.parse((await run("auth-status", "--json")).stdout);
  assert.equal(list.proposals[0].authorizationState, "revoked");
  assert.deepEqual(read(lane), stopped.doc);
});
