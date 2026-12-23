// idea-3479: a lead stamps an authorized Promise landed / part-landed with a merge SHA on origin/master; undoable, revision-bound.
import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "vs-landing-"));
const repo = mkdtempSync(join(tmpdir(), "vs-landing-repo-"));
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
process.env.VIBESQUAD_TEAMS_FILE = join(root, "teams.json");
writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({ teams: [
  { id: "alpha", name: "Alpha", paths: [repo], lanes: [{ id: "alpha", hub: true }, { id: "ui" }] },
] }));

const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8",
  env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
git("init", "-q", "-b", "master");
git("commit", "-q", "--allow-empty", "-m", "base");
const merged = git("rev-parse", "HEAD");
git("update-ref", "refs/remotes/origin/master", merged);
git("checkout", "-q", "-b", "side");
git("commit", "-q", "--allow-empty", "-m", "not landed");
const unmerged = git("rev-parse", "HEAD");
git("checkout", "-q", "master");

const proposals = await import("../server/proposals.mjs");
const scheduler = await import("../server/studio-scheduler.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
const { getLocalToken } = await import("../server/auth.mjs");
const { cockpitTrack } = await import("../src/shellV2Logic.ts");
const slotFor = (p) => cockpitTrack({ projects: {}, work: [], promises: [p] }, "alpha", []).slots.find(s => s.work.workId === `promise:${p.proposalId}`);

const owner = { kind: "owner", id: "owner" };
const lead = { kind: "agent", id: "lead", role: "lead" };
const promise = { kind: "deliver", direction: "d", accountableLead: "lead", acceptanceScene: "s", completionCondition: "c", spendingLimit: { maxTokens: 5 } };
const cfg = { teams: [{ id: "alpha", lanes: [{ id: "ui", path: repo }] }] };
const home = mkdtempSync(join(tmpdir(), "vs-landing-home-"));
const status = (work = {}) => {
  if (Object.keys(work).length) {
    execFileSync("mkdir", ["-p", join(home, "studio-scheduler")]);
    writeFileSync(join(home, "studio-scheduler", "state.json"), JSON.stringify({ projects: {}, work, events: [], opLog: {}, opOrder: [], pending: {} }));
  }
  return scheduler.schedulerStatus({ homeDir: home, rootDir: repo, teamsConfig: cfg }).promises;
};
const find = (id, work) => status(work).find(p => p.proposalId === id);
function authorized(id) {
  proposals.upsertProposal("alpha", "ui", { id, title: id, promise }, owner, repo, repo);
  const { proposal } = proposals.authorizeProposalBuild("alpha", "ui", { proposalId: id, revision: 1 }, owner, repo, repo);
  return proposal;
}
const land = (id, extra = {}, actor = lead) => proposals.landProposal("alpha", "ui", { proposalId: id, sha: merged, ...extra }, actor, repo, repo);

test("landed: the promise reports landed with its SHA and drops out of the Coming slots", async () => {
  authorized("full");
  assert.equal(find("full").state, "awaiting-start");
  const { landing } = land("full");
  assert.deepEqual({ kind: landing.kind, sha: landing.sha, revision: landing.revision }, { kind: "landed", sha: merged, revision: 1 });
  const p = find("full");
  assert.equal(p.state, "landed");
  assert.equal(p.landedSha, merged);
  assert.equal(p.landedAt, landing.landedAt);
  assert.equal(slotFor(p), undefined);
});

test("part-landed stays listed, marked; live work keeps in-progress and carries the part-landed info", () => {
  authorized("part");
  land("part", { part: true });
  assert.equal(find("part").state, "part-landed");
  assert.equal(find("part").landing, "part-landed");
  assert.equal(slotFor(find("part")).label, "Part landed");
  const live = find("part", { w1: { workId: "w1", project: "alpha", lane: "ui", promiseRef: "proposal:part", authRevision: 1, state: "active" } });
  assert.deepEqual({ state: live.state, landing: live.landing, sha: live.landedSha, workIds: live.workIds },
    { state: "in-progress", landing: "part-landed", sha: merged, workIds: ["w1"] });
});

test("a SHA not on origin/master, or not a commit, refuses and stamps nothing", () => {
  authorized("off");
  for (const sha of [unmerged, "deadbeefdeadbeef"]) {
    assert.throws(() => land("off", { sha }), e => e.code === "PROPOSAL_LANDING_NOT_ON_MASTER" && e.statusCode === 409);
  }
  assert.throws(() => land("off", { sha: "not-a-sha" }), e => e.code === "PROPOSAL_LANDING_SHA_INVALID");
  assert.equal(proposals.readLaneProposals("alpha", "ui", repo, repo).proposals.find(p => p.id === "off").landing, undefined);
  assert.equal(find("off").state, "awaiting-start");
});

test("a short SHA on master resolves to the full commit", () => {
  authorized("short");
  assert.equal(land("short", { sha: merged.slice(0, 9) }).landing.sha, merged);
});

test("unland restores the computed state and the audit trail keeps both stamp and undo", () => {
  authorized("undo");
  land("undo");
  assert.equal(find("undo").state, "landed");
  const { proposal } = proposals.unlandProposal("alpha", "ui", { proposalId: "undo" }, owner, repo, repo);
  assert.equal(proposal.landing, undefined);
  assert.deepEqual(proposal.landingLog.map(e => [e.action, e.kind, e.sha, e.revision, e.by.id]),
    [["land", "landed", merged, 1, "lead"], ["unland", "landed", merged, 1, "owner"]]);
  assert.equal(proposal.revision, 1, "stamps never bump the revision");
  assert.equal(find("undo").state, "awaiting-start");
  assert.throws(() => proposals.unlandProposal("alpha", "ui", { proposalId: "undo" }, owner, repo, repo), e => e.code === "PROPOSAL_NOT_LANDED");
});

test("re-authorization at a new revision ignores the old stamp", () => {
  authorized("reauth");
  land("reauth");
  proposals.upsertProposal("alpha", "ui", { id: "reauth", summary: "Revised" }, owner, repo, repo);
  proposals.authorizeProposalBuild("alpha", "ui", { proposalId: "reauth", revision: 2 }, owner, repo, repo);
  const p = find("reauth");
  assert.equal(p.revision, 2);
  assert.equal(p.state, "awaiting-start");
  assert.equal(p.landedSha, undefined);
  assert.equal(proposals.currentLanding(proposals.readLaneProposals("alpha", "ui", repo, repo).proposals.find(x => x.id === "reauth")), null);
});

test("only an authorized Promise lands; a worker or Buddy actor is refused", () => {
  proposals.upsertProposal("alpha", "ui", { id: "draft", title: "draft", promise }, owner, repo, repo);
  assert.throws(() => land("draft"), e => e.code === "PROPOSAL_NOT_AUTHORIZED");
  authorized("roles");
  for (const role of ["worker", "brainstorm", undefined]) {
    assert.throws(() => land("roles", {}, { kind: "agent", id: "w", ...(role && { role }) }), e => e.code === "PROPOSAL_LANDING_FORBIDDEN" && e.statusCode === 403);
  }
  assert.equal(land("roles", {}, owner).landing.landedBy.kind, "owner");
});

// HTTP route: workers and Buddies refused before any write; lead and Overlord stamp; unland clears.
const agents = {
  worker: { team: "alpha", lane: "ui", role: "worker" },
  buddy: { team: "alpha", lane: "ui", role: "brainstorm" },
  lead: { team: "alpha", lane: "ui", role: "lead" },
  hub: { team: "alpha", lane: "alpha", role: "lead", overlord: true },
};
const api = createVibesquadMiddleware(root, {
  verifyAgent: async ({ id, token }) => token === "good" && agents[id] ? { id, ...agents[id] } : null,
});
const server = http.createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
after(() => new Promise(resolve => server.close(resolve)));
const url = `http://127.0.0.1:${server.address().port}/__vibesquad/proposals`;
const post = async (headers, body) => {
  const r = await fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
};
const agent = id => ({ "x-vs-agent-id": id, "x-vs-agent-token": "good" });

test("HTTP: worker and Buddy refused; lead and Overlord stamp; owner unlands", async () => {
  authorized("http");
  for (const id of ["worker", "buddy"]) {
    const r = await post(agent(id), { team: "alpha", lane: "ui", action: "land-promise", proposalId: "http", sha: merged });
    assert.equal(r.status, 403, JSON.stringify(r.json));
  }
  assert.equal(proposals.readLaneProposals("alpha", "ui", repo, repo).proposals.find(p => p.id === "http").landing, undefined);
  const bad = await post(agent("lead"), { action: "land-promise", proposalId: "http", sha: unmerged });
  assert.equal(bad.status, 409);
  assert.equal(bad.json.code, "PROPOSAL_LANDING_NOT_ON_MASTER");
  const ok = await post(agent("lead"), { action: "land-promise", proposalId: "http", sha: merged, part: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.landing.kind, "part-landed");
  const hub = await post(agent("hub"), { team: "alpha", lane: "ui", action: "land-promise", proposalId: "http", sha: merged });
  assert.equal(hub.status, 200, JSON.stringify(hub.json));
  assert.equal(hub.json.landing.kind, "landed");
  const undo = await post({ "x-vibesquad-token": getLocalToken() }, { team: "alpha", lane: "ui", action: "unland-promise", proposalId: "http" });
  assert.equal(undo.status, 200, JSON.stringify(undo.json));
  assert.equal(undo.json.landing, null);
  assert.deepEqual(undo.json.proposal.landingLog.map(e => e.action), ["land", "land", "unland"]);
});

test("CLI parses vs proposal landed --sha --part and unland", async () => {
  const { parseArgs } = await import("../cli/vs.mjs");
  const f = parseArgs(["proposal", "landed", "p1", "--sha", merged, "--part", "--lane", "ui"]);
  assert.deepEqual([f._, f.sha, f.part, f.lane], [["proposal", "landed", "p1"], merged, true, "ui"]);
  assert.deepEqual(parseArgs(["proposal", "unland", "p1"])._, ["proposal", "unland", "p1"]);
});
