import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { markDocRead, readDocWatermark } from "../server/doc-reads.mjs";
import { authorizeProposalBuild, revokeProposalBuild, upsertProposal } from "../server/proposals.mjs";
import { createVibesquadMiddleware, handleProposals } from "../server/vibesquad-api.mjs";

const home = process.env.VIBESQUAD_HOME;
const owner = { kind: "owner", id: "owner" };
const promise = { kind: "explore", curiosity: "Which layout?", experiment: "Compare two", spendingLimit: { maxUnits: 1 } };
const devices = ["owner", "bug-tester"].map(role => ({
  id: role, role, allowedTeams: ["alpha"], tokenHash: createHash("sha256").update(`fixture-device-${role}`).digest("hex"),
}));
const deviceBytes = "\uFEFF" + JSON.stringify({ devices });
writeFileSync(join(home, "devices.json"), deviceBytes);
const paired = { "x-vs-device-token": "fixture-device-owner" };
const tester = { "x-vs-device-token": "fixture-device-bug-tester" };
const agent = id => ({ "x-vs-agent-id": id, "x-vs-agent-token": "good" });
const lead = { team: "alpha", lane: "ui", role: "lead" };
const agents = {
  lead, buddy: { ...lead, role: "brainstorm" }, worker: { ...lead, role: "worker" },
  tester: { ...lead, role: "tester" }, hub: { ...lead, lane: "desk", overlord: true },
  other: { ...lead, team: "beta" }, alias: { ...lead, lane: "design" }, removed: { ...lead, lane: "old" },
};

function fixture() {
  const root = mkdtempSync(join(home, "find-"));
  const ui = join(root, "ui-project");
  const beta = join(root, "beta-project");
  for (const path of [root, ui, beta]) mkdirSync(join(path, ".git"), { recursive: true });
  const teams = [
    { id: "beta", name: "Beta", paths: [beta], lanes: [{ id: "ui" }, { id: "other" }] },
    { id: "alpha", name: "Studio", paths: [root], lanes: [
      { id: "desk", hub: true, aliases: ["ui"] }, { id: "ui", aliases: ["design"], paths: [ui] },
      { id: "empty" }, { id: "old", state: "removed" },
    ] },
  ];
  process.env.VIBESQUAD_TEAMS_FILE = join(root, "teams.json");
  const saveTeams = () => writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, "\uFEFF" + JSON.stringify({ teams }));
  saveTeams();
  const api = createVibesquadMiddleware(root, {
    verifyAgent: async ({ id, token }) => token === "good" && agents[id] ? { id, ...agents[id] } : null,
  });
  // Exercise the middleware, including auth, without opening a listener.
  async function request(query, status = 200, headers = paired, method = "GET") {
    const req = {
      url: "/__vibesquad/proposals/find?" + query, method, headers: { host: "localhost", ...headers },
      socket: { localAddress: "127.0.0.1" },
    };
    const res = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
    await api(req, res, () => assert.fail("route fell through"));
    assert.equal(res.statusCode, status, `${method} ${query} ${JSON.stringify(res.body).slice(0, 200)}`);
    if (status === 200) assert.equal(res.body.ok, true);
    else {
      assert.equal(res.body.items, undefined);
      assert.equal(res.body.proposal, undefined);
    }
    return res.body;
  }
  function seed(lane, id, patch = {}, team = "alpha") {
    const baseDir = team === "beta" ? beta : lane === "ui" ? ui : root;
    return upsertProposal(team, lane, { id, title: id, status: "open", promise, ...patch }, owner, root, baseDir);
  }
  return { root, ui, teams, saveTeams, seed, request };
}

const pending = "teamId=alpha&pending=1";
const find = id => "teamId=alpha&proposalId=" + id;

test("owner finds hub and feature proposals only in the exact Squad and checkout", async () => {
  const { request, seed } = fixture();
  const hub = seed("desk", "hub-prop").proposal;
  const feature = seed("ui", "prop-abcdef12").proposal;
  seed("old", "hub-prop");
  seed("ui", feature.id, { title: "Other Squad" }, "beta");
  seed("other", "elsewhere", {}, "beta");
  for (const [laneId, proposal] of [["desk", hub], ["ui", feature]]) {
    assert.deepEqual(await request(find(proposal.id)), { ok: true, laneId, proposal, authorizationState: "none" });
  }
  assert.equal((await request("teamId=beta&proposalId=" + feature.id)).proposal.title, "Other Squad");
  await request(find("elsewhere"), 404);
  assert.deepEqual((await request(pending)).items.map(i => i.proposal.title), [hub.title, feature.title]);
});

test("both selectors reject a team prefix, display name, case variant or wrong agent team", async () => {
  const { request, seed } = fixture();
  seed("ui", "mine");
  seed("ui", "mine", {}, "beta");
  for (const selector of ["proposalId=mine", "pending=1"]) {
    for (const teamId of ["alph", "Studio", "ALPHA", "missing"]) {
      await request(`teamId=${teamId}&${selector}`, 404);
    }
    for (const id of ["lead", "buddy"]) {
      for (const teamId of ["alph", "ALPHA", "beta"]) {
        await request(`teamId=${teamId}&${selector}`, 403, agent(id));
      }
    }
  }
});

test("verified leads and Buddies stay on their exact lane, including the hub lead", async () => {
  const { request, seed } = fixture();
  seed("desk", "hub-prop");
  seed("ui", "mine");
  for (const id of ["lead", "buddy"]) {
    assert.equal((await request(find("mine"), 200, agent(id))).laneId, "ui");
    assert.deepEqual((await request(pending, 200, agent(id))).items.map(i => i.proposal.id), ["mine"]);
    await request(find("hub-prop"), 404, agent(id));
    await request(pending + "&lane=desk", 400, agent(id));
  }
  await request(find("mine"), 404, agent("hub"));
  assert.deepEqual((await request(pending, 200, agent("hub"))).items.map(i => i.laneId), ["desk"]);
});

test("workers, testers and other unbound callers get 403 in both modes", async () => {
  const { request, seed } = fixture();
  seed("ui", "mine");
  for (const headers of [{}, tester, { ...tester, ...agent("lead") }, ...["worker", "tester", "other", "alias", "removed", "unknown"].map(agent)]) {
    await request(find("mine"), 403, headers);
    await request(pending, 403, headers);
  }
});

test("GET requires one exact teamId and a single unambiguous selector", async () => {
  const { request } = fixture();
  for (const query of [
    "", "teamId=alpha", "pending=1", "team=alpha&pending=1", "teamId=&pending=1", "teamId=../x&pending=1",
    find(""), find("@x"), find("bad%20id"), find("a".repeat(65)), "teamId=alpha&pending=0", "teamId=alpha&pending=true",
    pending + "&proposalId=x", pending + "&pending=1", pending + "&teamId=beta", find("x") + "&proposalId=y",
    ...["lane", "laneId", "team", "baseDir", "id", "all"].map(key => pending + "&" + key + "=x"),
  ]) await request(query, 400);
  for (const method of ["HEAD", "POST", "PUT", "DELETE"]) await request(pending, 405, paired, method);
  assert.deepEqual(await request(pending), { ok: true, items: [], complete: true });
});

test("pending includes only open promises with none, stale or revoked authorization", async () => {
  const { request, seed, root, ui } = fixture();
  seed("desk", "fresh");
  seed("desk", "no-terms", { promise: undefined });
  for (const status of ["draft", "accepted", "rejected", "superseded"]) seed("desk", status, { status });
  for (const id of ["authorized", "stale", "revoked"]) {
    seed("ui", id);
    const input = { proposalId: id, revision: 1 };
    authorizeProposalBuild("alpha", "ui", input, owner, root, ui);
    if (id === "revoked") revokeProposalBuild("alpha", "ui", input, owner, root, ui);
    if (id === "stale") seed("ui", id, { title: "Edited" });
    assert.equal((await request(find(id))).authorizationState, id);
  }
  assert.equal((await request(find("rejected"))).proposal.status, "rejected");
  const { items } = await request(pending);
  assert.deepEqual(items.map(i => [i.laneId, i.proposal.id, i.authorizationState]), [
    ["desk", "fresh", "none"], ["ui", "stale", "stale"], ["ui", "revoked", "revoked"],
  ]);
});

test("find matches the existing lane GET after an authorized edit and pending includes the stale revision", async () => {
  const { request, seed, root } = fixture();
  const id = "edited";
  seed("desk", id);
  authorizeProposalBuild("alpha", "desk", { proposalId: id, revision: 1 }, owner, root);
  assert.equal((await request(find(id))).authorizationState, "authorized");
  assert.deepEqual((await request(pending)).items, []);

  seed("desk", id, { title: "Changed terms" });
  const req = { method: "GET", url: "/__vibesquad/proposals?teamId=alpha&lane=desk&id=" + id };
  const res = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
  await handleProposals(req, res, owner, root);
  assert.equal(res.statusCode, 200);
  const { authorizationState, ...proposal } = res.body.proposal;
  assert.equal(authorizationState, "stale");
  assert.equal(proposal.revision, 2);
  assert.equal(proposal.buildAuthorization.revision, 1);
  const expected = { laneId: "desk", proposal, authorizationState };
  assert.deepEqual(await request(find(id)), { ok: true, ...expected });
  assert.deepEqual(await request(pending), { ok: true, items: [expected], complete: true });
});

test("duplicates conflict before filtering and only across visible lanes", async () => {
  const { request, seed } = fixture();
  seed("desk", "same");
  seed("desk", "unique");
  seed("ui", "same", { status: "rejected" });
  for (const query of [pending, find("same"), find("unique")]) {
    assert.equal((await request(query, 409)).code, "PROPOSAL_AMBIGUOUS");
  }
  assert.equal((await request(find("same"), 200, agent("lead"))).laneId, "ui");
  assert.deepEqual((await request(pending, 200, agent("lead"))).items, []);
});

test("unreadable and invalid later documents block every owner result without exposing other lanes to agents", async () => {
  const { request, seed, root } = fixture();
  seed("desk", "first");
  const dir = join(root, "docs", "lanes", "empty");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "PROPOSALS.json");
  for (const bytes of ["{", '{"schemaVersion":1,"laneId":"wrong","proposals":[]}']) {
    writeFileSync(file, bytes);
    for (const query of [pending, find("first"), find("absent")]) {
      assert.equal((await request(query, 409)).code, "PROPOSALS_UNREADABLE");
    }
    assert.equal(readFileSync(file, "utf8"), bytes);
    await request(find("first"), 200, agent("hub"));
  }
});

test("a non-file proposal artifact fails closed for both selectors", async () => {
  const { request, seed, root } = fixture();
  seed("desk", "first");
  mkdirSync(join(root, "docs", "lanes", "empty", "PROPOSALS.json"), { recursive: true });
  for (const query of [pending, find("first")]) {
    assert.equal((await request(query, 409)).code, "PROPOSALS_UNREADABLE");
  }
});

test("missing configured checkouts cannot fall back to the team or server root", async () => {
  const { request, seed, teams, saveTeams, root } = fixture();
  seed("desk", "first");
  teams[1].lanes[1].paths = [join(root, "missing-ui")];
  saveTeams();
  await request(find("first"), 409);
  await request(pending, 409, agent("lead"));
  await request(find("first"), 200, agent("hub"));
  teams[1].lanes[1].paths = [];
  teams[1].paths = [join(root, "missing")];
  saveTeams();
  await request(find("first"), 409);
  await request(pending, 409);
});

test("lookup and pending leave auth, registry, artifacts and document watermarks untouched", async () => {
  const { request, seed, root } = fixture();
  const { doc } = seed("desk", "first");
  const watermark = markDocRead("alpha", "desk", "proposals", doc);
  seed("desk", "next");
  seed("ui", "feature");
  const file = join(root, "docs", "lanes", "desk", "PROPOSALS.json");
  writeFileSync(file, "\uFEFF" + readFileSync(file, "utf8"));
  function snapshot() {
    return readdirSync(home, { recursive: true }).sort().map(name => {
      const path = join(home, name);
      const stat = statSync(path);
      return [name, stat.mtimeMs, stat.isFile() && readFileSync(path, "utf8")];
    });
  }
  const before = snapshot();
  await request(find("first"));
  assert.deepEqual(readDocWatermark("alpha", "desk", "proposals"), watermark);
  await request(pending);
  assert.deepEqual(readDocWatermark("alpha", "desk", "proposals"), watermark);
  assert.equal(readDocWatermark("alpha", "ui", "proposals"), null);
  await request(pending, 200, agent("buddy"));
  await request(find("missing"), 404);
  assert.deepEqual(snapshot(), before);
  assert.equal(readFileSync(join(home, "devices.json"), "utf8"), deviceBytes);
  assert.throws(() => statSync(join(home, "local-token")), { code: "ENOENT" });
});
