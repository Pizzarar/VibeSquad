// idea-3479: a lead stamps an authorized Promise landed / part-landed with a merge SHA on origin/master; undoable, revision-bound.
import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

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

test("revoke and re-authorize at the same revision clears the old stamp so the redo returns to Coming", () => {
  authorized("same-rev");
  land("same-rev");
  assert.equal(find("same-rev").state, "landed");
  assert.equal(slotFor(find("same-rev")), undefined);
  const revoked = proposals.revokeProposalBuild("alpha", "ui", { proposalId: "same-rev" }, owner, repo, repo).proposal;
  assert.equal(revoked.landing, undefined);
  assert.equal(proposals.currentLanding(revoked), null);
  assert.equal(revoked.landingLog.length, 1);
  assert.equal(revoked.landingLog[0].action, "land");
  const reauthed = proposals.authorizeProposalBuild("alpha", "ui", { proposalId: "same-rev", revision: 1 }, owner, repo, repo).proposal;
  assert.equal(reauthed.revision, 1);
  assert.equal(reauthed.landing, undefined);
  assert.equal(proposals.currentLanding(reauthed), null);
  const p = find("same-rev");
  assert.equal(p.revision, 1);
  assert.equal(p.state, "awaiting-start");
  assert.equal(p.landedSha, undefined);
  assert.equal(slotFor(p).label, "Authorized");
  // Also direct re-authorize at the same revision without revoking first.
  land("same-rev", { part: true });
  assert.equal(find("same-rev").state, "part-landed");
  const direct = proposals.authorizeProposalBuild("alpha", "ui", { proposalId: "same-rev", revision: 1 }, owner, repo, repo).proposal;
  assert.equal(direct.landing, undefined);
  assert.equal(find("same-rev").state, "awaiting-start");
  assert.deepEqual(direct.landingLog.map(e => [e.action, e.kind, e.revision]),
    [["land", "landed", 1], ["land", "part-landed", 1]]);
});

test("landingLog caps at MAX_ITEMS_PER_PROPOSAL keeping the newest entries", () => {
  authorized("logcap");
  const total = proposals.MAX_ITEMS_PER_PROPOSAL + 5;
  for (let i = 0; i < total; i++) {
    land("logcap", { part: i % 2 === 1 });
  }
  proposals.unlandProposal("alpha", "ui", { proposalId: "logcap" }, owner, repo, repo);
  const stored = proposals.readLaneProposals("alpha", "ui", repo, repo).proposals.find(p => p.id === "logcap");
  assert.equal(stored.landingLog.length, proposals.MAX_ITEMS_PER_PROPOSAL);
  assert.equal(stored.landingLog.at(-1).action, "unland");
  // Last 2 entries before unland were i=total-2 (53, part-landed) and i=total-1 (54, landed).
  assert.equal(stored.landingLog.at(-2).kind, (total - 1) % 2 === 1 ? "part-landed" : "landed");
  assert.equal(stored.landingLog.at(-3).kind, (total - 2) % 2 === 1 ? "part-landed" : "landed");
  // First retained entry corresponds to i=6 (total=55 + 1 unland = 56, drop oldest 6).
  assert.equal(stored.landingLog[0].action, "land");
  assert.equal(stored.landingLog[0].kind, 6 % 2 === 1 ? "part-landed" : "landed");
});

test("missing origin/master and nested non-git directories do not resolve or walk up", () => {
  const noOrigin = mkdtempSync(join(tmpdir(), "vs-landing-noorigin-"));
  const g = (...args) => execFileSync("git", ["-C", noOrigin, ...args], { encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  g("init", "-q", "-b", "master");
  g("commit", "-q", "--allow-empty", "-m", "only local");
  const localCommit = g("rev-parse", "HEAD");
  assert.equal(proposals.shaOnOriginMaster(noOrigin, localCommit), null);
  proposals.upsertProposal("alpha", "ui", { id: "no-origin", title: "no-origin", promise }, owner, noOrigin, noOrigin);
  proposals.authorizeProposalBuild("alpha", "ui", { proposalId: "no-origin", revision: 1 }, owner, noOrigin, noOrigin);
  assert.throws(
    () => proposals.landProposal("alpha", "ui", { proposalId: "no-origin", sha: localCommit }, lead, noOrigin, noOrigin),
    e => e.code === "PROPOSAL_LANDING_NOT_ON_MASTER" && e.statusCode === 409,
  );
  assert.equal(proposals.readLaneProposals("alpha", "ui", noOrigin, noOrigin).proposals.find(p => p.id === "no-origin").landing, undefined);

  // Real repo root works, nested non-git dir inside it must not walk up to parent repo.
  assert.equal(proposals.shaOnOriginMaster(repo, merged), merged);
  const nested = join(repo, "nested-no-git");
  mkdirSync(nested, { recursive: true });
  assert.equal(proposals.shaOnOriginMaster(nested, merged), null);
  assert.equal(proposals.shaOnOriginMaster(join(repo, "does-not-exist"), merged), null);
});

test("main-default repos resolve origin/main (with or without origin/HEAD) and fail closed otherwise", () => {
  const mkMainRepo = (prefix, { setOriginHead = true, setOriginMain = true, pushSide = false } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    const g = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
    g("init", "-q", "-b", "main");
    g("commit", "-q", "--allow-empty", "-m", "main base");
    const mainSha = g("rev-parse", "HEAD");
    if (setOriginMain) g("update-ref", "refs/remotes/origin/main", mainSha);
    if (setOriginHead) g("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    g("checkout", "-q", "-b", "side");
    g("commit", "-q", "--allow-empty", "-m", "unmerged side");
    const sideSha = g("rev-parse", "HEAD");
    if (pushSide) g("update-ref", "refs/remotes/origin/side", sideSha);
    else g("checkout", "-q", "main");
    return { dir, mainSha, sideSha };
  };

  // With origin/HEAD -> origin/main
  const withHead = mkMainRepo("vs-landing-main-head-");
  assert.equal(proposals.shaOnOriginMaster(withHead.dir, withHead.mainSha), withHead.mainSha);
  assert.equal(proposals.shaOnOriginMaster(withHead.dir, withHead.mainSha.slice(0, 9)), withHead.mainSha);
  assert.equal(proposals.shaOnOriginMaster(withHead.dir, withHead.sideSha), null);
  proposals.upsertProposal("alpha", "ui", { id: "main-ok", title: "main-ok", promise }, owner, withHead.dir, withHead.dir);
  proposals.authorizeProposalBuild("alpha", "ui", { proposalId: "main-ok", revision: 1 }, owner, withHead.dir, withHead.dir);
  assert.equal(
    proposals.landProposal("alpha", "ui", { proposalId: "main-ok", sha: withHead.mainSha }, lead, withHead.dir, withHead.dir).landing.sha,
    withHead.mainSha,
  );
  assert.throws(
    () => proposals.landProposal("alpha", "ui", { proposalId: "main-ok", sha: withHead.sideSha }, lead, withHead.dir, withHead.dir),
    e => e.code === "PROPOSAL_LANDING_NOT_ON_MASTER" && e.statusCode === 409,
  );

  // Without origin/HEAD, checked out on a pushed feature branch: must validate against origin/main, not origin/side.
  const noHead = mkMainRepo("vs-landing-main-nohead-", { setOriginHead: false, pushSide: true });
  assert.equal(proposals.shaOnOriginMaster(noHead.dir, noHead.mainSha), noHead.mainSha);
  assert.equal(proposals.shaOnOriginMaster(noHead.dir, noHead.sideSha), null);

  // Local-only main (no refs/remotes/origin/main): fail closed.
  const noOrigin = mkMainRepo("vs-landing-main-noorigin-", { setOriginHead: false, setOriginMain: false });
  assert.equal(proposals.shaOnOriginMaster(noOrigin.dir, noOrigin.mainSha), null);
  proposals.upsertProposal("alpha", "ui", { id: "main-local", title: "main-local", promise }, owner, noOrigin.dir, noOrigin.dir);
  proposals.authorizeProposalBuild("alpha", "ui", { proposalId: "main-local", revision: 1 }, owner, noOrigin.dir, noOrigin.dir);
  assert.throws(
    () => proposals.landProposal("alpha", "ui", { proposalId: "main-local", sha: noOrigin.mainSha }, lead, noOrigin.dir, noOrigin.dir),
    e => e.code === "PROPOSAL_LANDING_NOT_ON_MASTER" && e.statusCode === 409,
  );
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
  for (const id of ["worker", "buddy"]) {
    const refused = await post(agent(id), { team: "alpha", lane: "ui", action: "unland-promise", proposalId: "http" });
    assert.equal(refused.status, 403, JSON.stringify(refused.json));
    if (id === "buddy") assert.equal(refused.json.code, "PROPOSAL_LANDING_FORBIDDEN");
  }
  assert.equal(proposals.readLaneProposals("alpha", "ui", repo, repo).proposals.find(p => p.id === "http").landing?.kind, "landed");
  const undo = await post({ "x-vibesquad-token": getLocalToken() }, { team: "alpha", lane: "ui", action: "unland-promise", proposalId: "http" });
  assert.equal(undo.status, 200, JSON.stringify(undo.json));
  assert.equal(undo.json.landing, null);
  assert.deepEqual(undo.json.proposal.landingLog.map(e => e.action), ["land", "land", "unland"]);
  const logLines = readFileSync(join(process.env.VIBESQUAD_HOME, "logs", "alpha--ui.jsonl"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line)).filter(e => e.refs?.includes("proposal:http"));
  assert.deepEqual(logLines.map(e => [e.agent, e.type]), [["lead", "metric"], ["hub", "metric"], ["you", "you"]]);
  assert.match(logLines[0].text, /stamped part-landed/);
  assert.match(logLines[1].text, /stamped landed/);
  assert.match(logLines[2].text, /unland/);
});

test("CLI parses vs proposal landed --sha --part and unland", async () => {
  const { parseArgs } = await import("../cli/vs.mjs");
  const f = parseArgs(["proposal", "landed", "p1", "--sha", merged, "--part", "--lane", "ui"]);
  assert.deepEqual([f._, f.sha, f.part, f.lane], [["proposal", "landed", "p1"], merged, true, "ui"]);
  assert.deepEqual(parseArgs(["proposal", "unland", "p1"])._, ["proposal", "unland", "p1"]);
});

test("CLI vs proposal landed and unland work end to end against the API", async () => {
  authorized("cli-e2e");
  const cli = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));
  const exec = promisify(execFile);
  const run = (args, caller = {}) => exec(process.execPath, [cli, "proposal", ...args], {
    cwd: root,
    env: { ...process.env, VIBESQUAD_PORT: String(server.address().port), ...caller },
    timeout: 10_000,
  });
  const leadEnv = { VS_AGENT_ID: "lead", VS_AGENT_TOKEN: "good" };
  const workerEnv = { VS_AGENT_ID: "worker", VS_AGENT_TOKEN: "good" };
  const buddyEnv = { VS_AGENT_ID: "buddy", VS_AGENT_TOKEN: "good" };

  await assert.rejects(
    run(["landed", "cli-e2e", "--sha", merged, "--lane", "ui", "--team", "alpha"], workerEnv),
    e => e.code === 1 && /403:/.test(e.stderr),
  );
  await assert.rejects(
    run(["landed", "cli-e2e", "--sha", unmerged, "--lane", "ui", "--team", "alpha"], leadEnv),
    e => e.code === 1 && /409:/.test(e.stderr) && /not on origin\/master/.test(e.stderr),
  );
  const partOut = JSON.parse((await run(["landed", "cli-e2e", "--sha", merged, "--part", "--lane", "ui", "--team", "alpha", "--json"], leadEnv)).stdout);
  assert.equal(partOut.ok, true);
  assert.equal(partOut.landing.kind, "part-landed");
  assert.equal(partOut.landing.sha, merged);

  const landed = await run(["landed", "cli-e2e", "--sha", merged, "--lane", "ui", "--team", "alpha"], leadEnv);
  assert.match(landed.stdout, new RegExp(`Stamped cli-e2e landed at ${merged.slice(0, 12)} \\(revision 1\\)`));
  assert.equal(find("cli-e2e").state, "landed");

  for (const callerEnv of [workerEnv, buddyEnv]) {
    await assert.rejects(
      run(["unland", "cli-e2e", "--lane", "ui", "--team", "alpha"], callerEnv),
      e => e.code === 1 && /403:/.test(e.stderr),
    );
  }
  assert.equal(find("cli-e2e").state, "landed");

  getLocalToken(); // ensure the hermetic home has its local-token file even if this test runs alone
  const cleared = await run(["unland", "cli-e2e", "--lane", "ui", "--team", "alpha"]);
  assert.match(cleared.stdout, /Cleared the landing stamp on cli-e2e/);
  assert.equal(find("cli-e2e").state, "awaiting-start");
});
