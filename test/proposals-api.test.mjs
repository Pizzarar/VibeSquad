import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "vs-proposals-api-"));
const artCheckout = mkdtempSync(join(tmpdir(), "vs-proposals-art-"));
mkdirSync(join(root, ".git"));
mkdirSync(join(artCheckout, ".git"));
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
process.env.VIBESQUAD_TEAMS_FILE = join(root, "teams.json");
writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({ teams: [
  { id: "alpha", name: "Alpha", paths: [], lanes: [{ id: "alpha", hub: true }, { id: "ui", aliases: ["design"] }, { id: "art", paths: [basename(artCheckout)] }, { id: "broken" }] },
  { id: "beta", name: "Beta", paths: [], lanes: [{ id: "_desk", hub: true }, { id: "core" }] },
] }));

const { createPairCode, getLocalToken, redeemPairCode } = await import("../server/auth.mjs");
const { createVibesquadMiddleware, handleProposals } = await import("../server/vibesquad-api.mjs");
const { MAX_PROPOSALS_PER_LANE } = await import("../server/proposals.mjs");
const agents = {
  buddy: { team: "alpha", lane: "ui", role: "brainstorm" },
  lead: { team: "alpha", lane: "ui", role: "lead" },
  worker: { team: "alpha", lane: "ui", role: "worker" },
  hub: { team: "alpha", lane: "alpha", role: "lead", overlord: true },
  other: { team: "beta", lane: "core", role: "lead" },
  betaHub: { team: "beta", lane: "_desk", role: "lead", overlord: true },
};
const api = createVibesquadMiddleware(root, {
  verifyAgent: async ({ id, token }) => token === "good" && agents[id] ? { id, ...agents[id] } : null,
});
const server = http.createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => new Promise((resolve) => server.close(resolve)));
const url = `http://127.0.0.1:${server.address().port}/__vibesquad/proposals`;
const owner = { "x-vibesquad-token": getLocalToken() };
const agent = (id) => ({ "x-vs-agent-id": id, "x-vs-agent-token": "good" });
const paired = await redeemPairCode({ rawCode: createPairCode(undefined, null, { role: "bug-tester", allowedTeams: ["alpha"] }) });
assert.equal(paired.state, "paired");
const tester = { authorization: `Bearer ${paired.token}` };
const target = { team: "alpha", lane: "ui" };
const proposal = (id) => ({ action: "upsert-proposal", patch: { id, title: "Change the menu" } });
const dissent = { action: "upsert-dissent", patch: { id: "d", position: "Keep it", rationale: "Familiar" } };

async function request(headers, status, { query = {}, body, operation = "" } = {}) {
  const response = await fetch(url + operation + "?" + new URLSearchParams(query), {
    method: body === undefined ? "GET" : "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const json = await response.json();
  assert.equal(response.status, status, JSON.stringify(json).slice(0, 300));
  if (status === 200) assert.equal(json.ok, true);
  return json;
}

test("owner can list, show, accept, reject and overrule", async () => {
  const created = await request(owner, 200, { body: { ...target, ...proposal("one") } });
  assert.deepEqual(created.proposal.author, { kind: "owner", id: "owner" });
  for (const status of ["accepted", "rejected"]) {
    const body = { ...target, action: "upsert-proposal", patch: { id: "one", status } };
    assert.equal((await request(owner, 200, { body })).proposal.status, status);
  }
  const body = { ...target, ...dissent, proposalId: "one" };
  await request(owner, 200, { body });
  const result = await request(owner, 200, { body: { ...body, patch: { id: "d", status: "overruled" } } });
  assert.equal(result.dissent.status, "overruled");
  const doc = await request(owner, 200, { query: target });
  const projected = { ...result.proposal, authorizationState: "none" };
  assert.deepEqual(doc.proposals, [projected]);
  assert.deepEqual(await request(owner, 200, { query: { ...target, id: "one" } }),
    { ok: true, laneId: "ui", stage: "exploring", proposal: projected });
});

for (const id of ["buddy", "lead"]) {
  test(`${id} reads and writes its lane with verified authors and cannot give owner verdicts`, async () => {
    const headers = agent(id);
    const fake = { kind: "owner", id: "owner" };
    const spoof = { actor: fake, author: fake, baseDir: join(root, "wrong") };
    const writer = { kind: "agent", id, role: agents[id].role };
    const create = proposal(id);
    const result = await request(headers, 200, { body: { ...create, ...spoof, patch: { ...create.patch, ...spoof } } });
    assert.deepEqual(result.proposal.author, writer);
    const parent = { teamId: "alpha", lane: "design", proposalId: id };
    const comparison = { label: "Steps", today: "Two", proposed: "One" };
    const compare = await request(headers, 200, { body: { ...parent, action: "upsert-comparison", patch: comparison } });
    assert.equal(compare.comparison.today, "Two");
    const assume = await request(headers, 200, { body: { ...parent, action: "upsert-assumption", patch: { text: "Faster" } } });
    assert.equal(assume.assumption.status, "unverified");
    const body = { ...parent, ...dissent, ...spoof, patch: { ...dissent.patch, ...spoof } };
    const saved = await request(headers, 200, { body });
    assert.deepEqual(saved.dissent.author, writer);
    assert.equal(saved.proposal.revision, 4);
    for (const status of ["accepted", "rejected", "overruled"]) {
      const action = status === "overruled" ? "upsert-dissent" : "upsert-proposal";
      const patch = { id: status === "overruled" ? "d" : id, status };
      const denied = await request(headers, 403, { body: { ...parent, ...spoof, action, patch } });
      assert.equal(denied.code, "PROPOSAL_OWNER_ONLY");
    }
    assert.equal((await request(headers, 200)).laneId, "ui");
    assert.deepEqual((await request(headers, 200, { query: { ...target, id } })).proposal, { ...saved.proposal, authorizationState: "none" });
  });
}

test("both methods deny workers, testers, read-only, invalid, off-lane and other-Squad callers", async () => {
  for (const [headers, scope = target] of [
    [agent("worker")], [tester], [{ ...tester, ...agent("lead") }], [{}], [{ ...owner, ...agent("worker") }],
    [{ ...agent("lead"), "x-vs-agent-token": "bad" }], [agent("other")], [agent("betaHub")],
    [agent("betaHub"), { lane: "ui" }], [agent("betaHub"), { lane: "design" }], [agent("betaHub"), { lane: "@art" }],
    [agent("lead"), { lane: "art" }], [agent("buddy"), { team: "beta", lane: "ui" }],
    [agent("lead"), { lane: "core" }],
  ]) {
    await request(headers, 403, { query: scope });
    await request(headers, 403, { body: { ...scope, ...proposal("denied") } });
  }
});

test("invalid JSON, body, action, patch and payload over 128 KiB are 400", async () => {
  for (const body of ["{", null, [], 7, {}, { team: "beta", lane: "ui", ...proposal("wrong") }, { action: "build" }, { action: "upsert-proposal", patch: [] },
    { ...proposal("large"), padding: "é".repeat(65536) }]) {
    await request(owner, 400, { body });
  }
});

test("missing proposals return 404 for show and item upserts", async () => {
  const read = await request(owner, 404, { query: { ...target, id: "missing" } });
  const write = await request(agent("buddy"), 404, { body: { ...dissent, proposalId: "missing" } });
  assert.equal(read.code, "PROPOSAL_NOT_FOUND");
  assert.deepEqual(write, read);
});

const artifact = (lane) => join(root, "docs", "lanes", lane, "PROPOSALS.json");
test("store cap returns a 400 with its code", async () => {
  const body = { lane: "full", ...proposal("seed") };
  const { doc, proposal: record } = await request(owner, 200, { body });
  doc.proposals = Array.from({ length: MAX_PROPOSALS_PER_LANE }, (_, i) => ({ ...record, id: "p" + i }));
  writeFileSync(artifact("full"), JSON.stringify(doc));
  assert.equal((await request(owner, 400, { body })).code, "PROPOSAL_LIMIT");
});

test("corrupt documents return 409 for list, show and write without overwriting", async () => {
  mkdirSync(join(root, "docs", "lanes", "broken"), { recursive: true });
  writeFileSync(artifact("broken"), "{");
  for (const query of [{ lane: "broken" }, { lane: "broken", id: "one" }]) {
    const read = await request(owner, 409, { query });
    assert.deepEqual(read, { ok: false, error: "Cannot read PROPOSALS.json", code: "PROPOSALS_UNREADABLE", unreadable: true });
  }
  const write = await request(owner, 409, { body: { lane: "broken", ...proposal("one") } });
  assert.equal(write.code, "PROPOSALS_UNREADABLE");
  assert.equal(readFileSync(artifact("broken"), "utf8"), "{");
});

test("storage faults return a path-free 503", async () => {
  mkdirSync(join(root, "docs", "lanes"), { recursive: true });
  writeFileSync(join(root, "docs", "lanes", "blocked"), "not a directory");
  const response = await request(owner, 503, { body: { lane: "blocked", ...proposal("one") } });
  assert.equal(response.retryable, true);
  assert.ok(!JSON.stringify(response).includes(root));
});

test("Desk includes hub and feature proposals and authorizes the selected lane", async () => {
  const hub = { team: "alpha", lane: "alpha" };
  const feature = { team: "alpha", lane: "art" };
  mkdirSync(join(root, "docs", "lanes", "broken"), { recursive: true });
  writeFileSync(artifact("broken"), "{");
  const promise = { kind: "explore", curiosity: "Will it work?", experiment: "Try it", spendingLimit: { maxUnits: 1 } };
  for (const scope of [hub, feature, { team: "beta", lane: "core" }]) {
    await request(owner, 200, { body: { ...scope, action: "upsert-proposal", patch: { id: "shared", title: scope.lane, promise } } });
  }
  for (const query of [hub, { teamId: "alpha", laneId: "alpha" }]) {
    const plainHub = await request(owner, 200, { query });
    assert.equal(plainHub.laneId, "alpha");
    assert.equal(plainHub.scope, undefined);
    assert.deepEqual(plainHub.proposals.map(p => p.title), ["alpha"]);
  }
  const project = { ...hub, scope: "team" };
  for (const query of [project, { ...project, lane: "_desk" }, { team: "alpha", scope: "team" }]) {
    const result = await request(owner, 200, { query });
    assert.deepEqual(result.proposals.filter(p => p.id === "shared").map(p => [p.laneId, p.title]), [
      ["alpha", "alpha"], ["art", "art"],
    ]);
  }
  assert.equal(JSON.parse(readFileSync(join(artCheckout, "docs", "lanes", "art", "PROPOSALS.json"))).laneId, "art");
  assert.deepEqual((await request(owner, 200, { query: project })).unreadableLanes, ["broken"]);
  const single = await request(owner, 200, { query: feature });
  assert.deepEqual(single.proposals.map(p => p.title), ["art"]);
  await request(agent("hub"), 403, { query: { ...hub, scope: "team" } });
  await request(tester, 403, { query: hub });
  const body = { ...feature, proposalId: "shared", revision: 1 };
  for (const [operation, state] of [["/authorize", "authorized"], ["/revoke-authorization", "revoked"]]) {
    for (const headers of [agent("lead"), tester, {}]) await request(headers, 403, { operation, body });
    await request(owner, 200, { operation, body });
    const { proposals } = await request(owner, 200, { query: project });
    assert.equal(proposals.find(p => p.id === "shared" && p.laneId === "art").authorizationState, state);
    assert.equal(proposals.find(p => p.id === "shared" && p.laneId === "alpha").authorizationState, "none");
  }
  const apply = { teamId: "alpha", laneId: single.laneId, proposalId: "shared", revision: 1,
    kind: "explore", sourceRef: "message:rn-111/123", text: "Try touch input too" };
  await request(agent("lead"), 403, { operation: "/apply", body: apply });
  await request(owner, 200, { operation: "/apply", body: apply });
  const { proposals } = await request(owner, 200, { query: project });
  assert.equal(proposals.find(p => p.id === "shared" && p.laneId === "art").sourceRefs[0].text, apply.text);
  assert.equal(proposals.find(p => p.id === "shared" && p.laneId === "alpha").sourceRefs, undefined);
  for (const query of [{ ...hub, lane: "../art" }, { ...hub, team: "../alpha", scope: "team" }]) {
    await request(owner, 400, { query });
  }
});

test("project id resolves an explicit Desk hub without broadening a named feature lane", async () => {
  const team = "beta";
  await request(owner, 200, { body: { team, lane: "core", ...proposal("shared") } });
  await request(owner, 200, { body: { team, lane: "_desk", ...proposal("hub-draft") } });
  for (const lane of ["_desk", "beta"]) {
    const listed = await request(owner, 200, { query: { team, lane } });
    assert.equal(listed.laneId, "_desk");
    assert.deepEqual(listed.proposals.map(p => p.id), ["hub-draft"]);
    const project = await request(owner, 200, { query: { team, lane, scope: "team" } });
    assert.equal(project.teamId, team);
    assert.deepEqual(project.proposals.map(p => p.laneId), ["_desk", "core"]);
  }
  const feature = await request(owner, 200, { query: { team, lane: "core" } });
  assert.equal(feature.laneId, "core");
  assert.deepEqual(feature.proposals.map(p => p.id), ["shared"]);
});

test("same-Squad Overlord reads, writes and dispatch-checks registered lanes with verified author, and stays fail-closed", async () => {
  const headers = agent("hub");
  const writer = { kind: "agent", id: "hub", role: "lead" };
  const fake = { kind: "owner", id: "owner" };
  const spoof = { actor: fake, author: fake, baseDir: join(root, "wrong") };

  // Write and read on another registered lane in the same Squad by id, alias, and @code -> canonical laneId.
  const created = await request(headers, 200, { body: { team: "alpha", lane: "ui", ...proposal("overlord-ui"), ...spoof } });
  assert.deepEqual(created.proposal.author, writer);
  const byAlias = await request(headers, 200, { query: { lane: "design", id: "overlord-ui" } });
  assert.equal(byAlias.laneId, "ui");
  assert.equal(byAlias.proposal.id, "overlord-ui");

  const artPromise = { kind: "explore", curiosity: "Does it fit?", experiment: "Try it", spendingLimit: { maxUnits: 1 } };
  const createdArt = await request(headers, 200, {
    body: { lane: "@art", action: "upsert-proposal", patch: { id: "overlord-art", title: "Art brief", promise: artPromise } },
  });
  assert.deepEqual(createdArt.proposal.author, writer);
  const listedArt = await request(headers, 200, { query: { lane: "@art" } });
  assert.equal(listedArt.laneId, "art");
  assert.ok(listedArt.proposals.some((p) => p.id === "overlord-art"));
  assert.equal(JSON.parse(readFileSync(join(artCheckout, "docs", "lanes", "art", "PROPOSALS.json"), "utf8")).laneId, "art");

  // Authorize via owner, then Overlord can dispatch-check by id and @code.
  await request(owner, 200, { operation: "/authorize", body: { team: "alpha", lane: "art", proposalId: "overlord-art", revision: 1 } });
  for (const lane of ["art", "@art"]) {
    const check = await request(headers, 200, { operation: "/dispatch-check", query: { lane, proposalId: "overlord-art" } });
    assert.equal(check.proposal.id, "overlord-art");
  }

  // Owner-only verdicts and operations remain 403 (with PROPOSAL_OWNER_ONLY at handler level) for Overlord.
  await request(headers, 200, { body: { lane: "ui", proposalId: "overlord-ui", ...dissent } });
  for (const status of ["accepted", "rejected", "overruled"]) {
    const action = status === "overruled" ? "upsert-dissent" : "upsert-proposal";
    const patch = { id: status === "overruled" ? "d" : "overlord-ui", status };
    const denied = await request(headers, 403, { body: { lane: "ui", proposalId: "overlord-ui", action, patch } });
    assert.equal(denied.code, "PROPOSAL_OWNER_ONLY");
  }
  for (const operation of ["/authorize", "/revoke-authorization"]) {
    await request(headers, 403, { operation, body: { team: "alpha", lane: "art", proposalId: "overlord-art", revision: 1 } });
  }
  await request(headers, 403, {
    operation: "/apply",
    body: { teamId: "alpha", laneId: "art", proposalId: "overlord-art", revision: 1, kind: "explore", sourceRef: "message:rn-1/1", text: "Nope" },
  });
  for (const op of ["authorize", "revoke-authorization", "apply"]) {
    let payload = "";
    const fakeRes = { statusCode: 0, setHeader() {}, end(body) { payload = body; } };
    await handleProposals({ method: "POST", url: `/__vibesquad/proposals/${op}`, headers: {} }, fakeRes, { kind: "agent", id: "hub", ...agents.hub }, root, op);
    assert.equal(fakeRes.statusCode, 403);
    assert.equal(JSON.parse(payload).code, "PROPOSAL_OWNER_ONLY");
  }

  // Cross-Squad and unregistered/traversal lane targets fail closed (403) for read, write, and dispatch-check.
  for (const scope of [
    { team: "beta", lane: "core" },
    { team: "beta", lane: "ui" },
    { lane: "core" },
    { lane: "_desk" },
    { lane: "../escape" },
    { lane: "nonexistent" },
    { lane: "@unknown" },
  ]) {
    await request(headers, 403, { query: scope });
    await request(headers, 403, { body: { ...scope, ...proposal("blocked") } });
  }
  for (const query of [
    { team: "beta", lane: "core", proposalId: "overlord-art" },
    { lane: "core", proposalId: "overlord-art" },
    { lane: "nonexistent", proposalId: "overlord-art" },
    { lane: "@unknown", proposalId: "overlord-art" },
  ]) {
    await request(headers, 403, { operation: "/dispatch-check", query });
  }
  // Other-Squad Overlord is denied dispatch-check on alpha's lane too.
  for (const query of [
    { team: "alpha", lane: "art", proposalId: "overlord-art" },
    { lane: "art", proposalId: "overlord-art" },
    { lane: "@art", proposalId: "overlord-art" },
  ]) {
    await request(agent("betaHub"), 403, { operation: "/dispatch-check", query });
  }
});
