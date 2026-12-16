import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = mkdtempSync(join(tmpdir(), "vs-promises-"));
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
process.env.VIBESQUAD_TEAMS_FILE = join(root, "teams.json");
writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({ teams: [
  { id: "alpha", name: "Alpha", paths: [], lanes: [{ id: "ui", aliases: ["design"] }] },
] }));
const {
  assertAuthorizedPromise, authorizeProposalBuild, readLaneProposals, recordProposalChoice,
  revokeProposalBuild, setProposalPromise, upsertProposal,
} = await import("../server/proposals.mjs");
const owner = { kind: "owner", id: "owner" };
const agent = { kind: "agent", id: "lead", role: "lead" };
const explore = { kind: "explore", curiosity: "Faster?", experiment: "Profile", spendingLimit: { maxUnits: 1 } };
const deliver = {
  kind: "deliver", direction: "Ship", accountableLead: "lead", acceptanceScene: "Open menu",
  completionCondition: "Within 100ms", spendingLimit: { maxMinutes: 10, maxTokens: 25, maxUsd: 0.5 },
  deadlineAt: "2028-02-29T00:00:00.125Z",
};
const choice = { reversible: true, withinBudget: true, summary: "Cache", rationale: "Reduce latency" };
const file = lane => join(root, "docs", "lanes", lane, "PROPOSALS.json");
const seed = (lane, patch = {}) => upsertProposal("alpha", lane, { id: "menu", title: "Menu", ...patch }, owner, root);
const set = (lane, promise) => setProposalPromise("alpha", lane, "menu", promise, agent, root);
const grant = (lane, revision) => authorizeProposalBuild("alpha", lane, { proposalId: "menu", revision }, owner, root);
const check = lane => assertAuthorizedPromise("alpha", lane, "menu", root);

test("set and upsert validate both promise kinds, caps and strict UTC calendar dates", () => {
  const lane = "validation";
  assert.deepEqual(seed(lane, { promise: explore }).proposal.promise, explore);
  const saved = set(lane, deliver);
  assert.deepEqual(saved.proposal.promise, deliver);
  for (const promise of [
    null, {}, { ...explore, kind: "other" }, { ...explore, curiosity: " " }, { ...explore, experiment: undefined },
    { ...explore, curiosity: "x".repeat(1001) }, { ...explore, experiment: "x".repeat(2001) },
    { ...explore, acceptanceScene: "" }, { ...deliver, accountableLead: "x".repeat(129) },
    ...["direction", "accountableLead", "acceptanceScene", "completionCondition"].map(key => ({ ...deliver, [key]: "" })),
    ...[undefined, null, [], {}, 1, { maxUsd: 1, unknown: 2 }, ...[0, -1, NaN, Infinity, "3", true, null]
      .map(maxTokens => ({ maxTokens, maxUnits: 1 }))].map(spendingLimit => ({ ...explore, spendingLimit })),
    ...[null, "tomorrow", "2027-02-29T00:00:00Z", "2026-01-01T24:00:00Z", "2027-01-01T00:00:00+01:00"]
      .map(deadlineAt => ({ ...deliver, deadlineAt })),
  ]) {
    assert.throws(() => set(lane, promise), { statusCode: 400 });
    assert.throws(() => seed(lane, { promise }), { statusCode: 400 });
  }
  assert.deepEqual(readLaneProposals("alpha", lane, root), saved.doc);
});

test("each promise change requires fresh authorization, including via upsert", () => {
  const lane = "revision";
  seed(lane, { promise: explore });
  let revision = 1;
  let promise = explore;
  for (const patch of [{}, { spendingLimit: { maxUnits: 2 } }, { deadlineAt: deliver.deadlineAt },
    { acceptanceScene: "Faster" }, { experiment: "Repeat" }, deliver]) {
    grant(lane, revision);
    promise = { ...promise, ...patch };
    const saved = set(lane, promise);
    assert.equal(saved.proposal.revision, ++revision);
    assert.equal(saved.authorizationState, "stale");
    assert.equal(check(lane).reason, "authorization_stale");
  }
  grant(lane, revision);
  assert.equal(check(lane).deadlineAt, deliver.deadlineAt);
  seed(lane, { promise: explore });
  assert.equal(check(lane).reason, "authorization_stale");
});

test("legacy records normalize choices, enforce append-only limits and reject malformed history", () => {
  const lane = "legacy";
  const { doc } = seed(lane, { choices: [choice], promise: explore });
  assert.deepEqual(doc.proposals[0].choices, []);
  delete doc.proposals[0].choices;
  writeFileSync(file(lane), JSON.stringify(doc));
  assert.deepEqual(check(lane).proposal.choices, []);
  const record = input => recordProposalChoice("alpha", lane, "menu", input, agent, root);
  for (const patch of [{ reversible: "false" }, { withinBudget: 1 }, { summary: "x".repeat(501) },
    { rationale: " " }, { category: "x".repeat(65) }]) {
    assert.throws(() => record({ ...choice, ...patch }), { statusCode: 400 });
  }
  const saved = record(choice);
  assert.equal(saved.choice.createdAt, saved.doc.updatedAt);
  assert.equal(saved.proposal.updatedAt, saved.doc.updatedAt);
  saved.proposal.choices = Array.from({ length: 99 }, (_, i) => ({ ...saved.choice, id: "choice-" + i }));
  writeFileSync(file(lane), JSON.stringify(saved.doc));
  assert.equal(record(choice).proposal.choices.length, 100);
  assert.throws(() => record(choice), { statusCode: 400 });
  saved.proposal.choices = null;
  writeFileSync(file(lane), JSON.stringify(saved.doc));
  assert.equal(check(lane).reason, "store_unreadable");
});

const { createPairCode, getLocalToken, redeemPairCode } = await import("../server/auth.mjs");
const { createVibesquadMiddleware, testerRouteAllowed } = await import("../server/vibesquad-api.mjs");
const middleware = createVibesquadMiddleware(root, {
  verifyAgent: async ({ id, token }) => token === "good" ? { id, team: "alpha", lane: "ui", role: id } : null,
});
const server = http.createServer((req, res) => middleware(req, res, () => res.writeHead(404).end()));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
after(() => new Promise(resolve => server.close(resolve)));
const route = "/__vibesquad/proposals";
const base = `http://127.0.0.1:${server.address().port}${route}`;
const agentHeaders = id => ({ "x-vs-agent-id": id, "x-vs-agent-token": "good" });
const dispatch = "/dispatch-check?team=alpha&lane=design&proposalId=menu";
async function request(path, status, body, headers = { "x-vibesquad-token": getLocalToken() }) {
  const res = await fetch(base + path, {
    method: body ? "POST" : "GET", headers: { ...headers, "content-type": "application/json" },
    body: body && JSON.stringify({ lane: "design", proposalId: "menu", ...body }),
  });
  const result = await res.json();
  assert.equal(res.status, status, JSON.stringify(result).slice(0, 300));
  if (status === 200) assert.equal(result.ok, true);
  else assert.equal(typeof result.error, "string");
  return result;
}

test("dispatch validates scope and shares the lane role gate with writes", async () => {
  for (const query of ["lane=ui", "proposalId=menu", "lane=../ui&proposalId=menu", "lane=ui&proposalId=bad!"]) {
    await request("/dispatch-check?" + query, 400);
  }
  await request(dispatch, 405, {});
  await request(dispatch.replace("design", "other"), 403, undefined, agentHeaders("lead"));
  await request(dispatch.replace("alpha", "other"), 403, undefined, agentHeaders("lead"));
  assert.equal(testerRouteAllowed("GET", route + "/dispatch-check"), false);
  const paired = await redeemPairCode({ rawCode: createPairCode(undefined, null, { role: "bug-tester", allowedTeams: ["alpha"] }) });
  assert.equal(paired.state, "paired");
  for (const headers of [agentHeaders("worker"), { authorization: `Bearer ${paired.token}` }]) {
    await request(dispatch, 403, undefined, headers);
    await request("", 403, { action: "record-choice", patch: choice }, headers);
    await request("", 403, { action: "set-promise", patch: explore }, headers);
  }
});

test("dispatch mirrors store denials and only in-budget reversible choices preserve the grant", async () => {
  const lane = "ui";
  const deny = async reason => {
    const result = check(lane);
    assert.equal(result.authorized, false);
    assert.equal(result.reason, reason);
    assert.deepEqual(await request(dispatch, 200), { ok: true, ...result });
  };
  await deny("proposal_not_found");
  seed(lane);
  await deny("promise_missing");
  const saved = await request("", 200, { action: "set-promise", patch: explore }, agentHeaders("brainstorm"));
  assert.equal(saved.authorizationState, "none");
  await deny("not_authorized");
  const { proposal } = grant(lane, 2);
  const expected = { authorized: true, promiseId: "menu", revision: 2, kind: "explore",
    spendingLimit: explore.spendingLimit, deadlineAt: null, proposal, promise: explore };
  assert.deepEqual(check(lane), expected);
  assert.deepEqual(await request(dispatch, 200, undefined, agentHeaders("lead")), { ok: true, ...expected });
  assert.deepEqual(await request(dispatch.replace("design", "@ui"), 200), { ok: true, ...expected });
  const before = readFileSync(file(lane), "utf8");
  for (const flags of [{ reversible: false }, { withinBudget: false }]) {
    const patch = { ...choice, ...flags };
    assert.throws(() => recordProposalChoice("alpha", lane, "menu", patch, agent, root),
      { status: 409, code: "CHOICE_REQUIRES_AUTH" });
    const result = await request("", 409, { action: "record-choice", patch }, agentHeaders("lead"));
    assert.equal(result.ok, false);
    assert.equal(result.code, "CHOICE_REQUIRES_AUTH");
    assert.equal(readFileSync(file(lane), "utf8"), before);
  }
  const result = await request("", 200, { action: "record-choice", patch: { ...choice, author: owner, id: "spoof" } }, agentHeaders("lead"));
  assert.deepEqual(result.choice.author, agent);
  assert.notEqual(result.choice.id, "spoof");
  assert.equal(result.authorizationState, "authorized");
  assert.equal(result.proposal.revision, 2);
  assert.deepEqual(check(lane).proposal.choices, [result.choice]);
  assert.equal(check(lane).authorized, true);
  set(lane, deliver);
  await deny("authorization_stale");
  grant(lane, 3);
  revokeProposalBuild("alpha", lane, { proposalId: "menu" }, owner, root);
  await deny("authorization_revoked");
  for (const status of ["rejected", "superseded"]) {
    seed(lane, { status });
    await deny("proposal_" + status);
  }
  proposal.promise.spendingLimit = {};
  writeFileSync(file(lane), JSON.stringify({ ...saved.doc, proposals: [proposal] }));
  await deny("store_unreadable");
});

test("CLI maps both kinds, numeric caps and strict choice booleans", async () => {
  seed("cli");
  const cli = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));
  const run = (...args) => promisify(execFile)(process.execPath, [cli, "proposal", ...args, "--lane", "cli", "--team", "alpha"], {
    cwd: root, env: { ...process.env, VIBESQUAD_PORT: String(server.address().port) }, timeout: 10000,
  });
  const json = async (...args) => JSON.parse((await run(...args, "--json")).stdout);
  const first = await json("promise", "menu", "--kind", "explore", "--curiosity", "Faster?", "--experiment", "Profile", "--max-units", "1");
  assert.deepEqual(first.proposal.promise, explore);
  const next = await json("promise", "menu", "--kind", "deliver", "--direction", "Ship", "--lead", "lead",
    "--acceptance", "Open menu", "--completion", "Within 100ms", "--deadline", deliver.deadlineAt,
    "--max-minutes", "10", "--max-tokens", "25", "--max-usd", "0.5");
  assert.deepEqual(next.proposal.promise, deliver);
  const args = ["choice", "menu", "--summary", choice.summary, "--rationale", choice.rationale,
    "--category", "design", "--within-budget", "true", "--reversible"];
  await assert.rejects(run(...args, "yes"), /true or false/);
  await assert.rejects(run(...args, "false"), /require owner authorization/);
  const result = await json(...args, "true");
  assert.equal(result.choice.category, "design");
  assert.equal(result.choice.reversible, true);
  assert.equal(result.proposal.revision, next.proposal.revision);
});
