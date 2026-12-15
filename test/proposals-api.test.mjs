import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "vs-proposals-api-"));
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
process.env.VIBESQUAD_TEAMS_FILE = join(root, "teams.json");
writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({ teams: [
  { id: "alpha", name: "Alpha", paths: [], lanes: [{ id: "alpha", hub: true }, { id: "ui", aliases: ["design"] }, { id: "art" }] },
  { id: "beta", name: "Beta", paths: [], lanes: [{ id: "core" }] },
] }));

const { createPairCode, getLocalToken, redeemPairCode } = await import("../server/auth.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
const { MAX_PROPOSALS_PER_LANE } = await import("../server/proposals.mjs");
const agents = {
  buddy: { team: "alpha", lane: "ui", role: "brainstorm" },
  lead: { team: "alpha", lane: "ui", role: "lead" },
  worker: { team: "alpha", lane: "ui", role: "worker" },
  hub: { team: "alpha", lane: "alpha", role: "lead", overlord: true },
  other: { team: "beta", lane: "core", role: "lead" },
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

async function request(headers, status, { query = {}, body } = {}) {
  const response = await fetch(url + "?" + new URLSearchParams(query), {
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
    [{ ...agent("lead"), "x-vs-agent-token": "bad" }], [agent("hub")], [agent("other")],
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
