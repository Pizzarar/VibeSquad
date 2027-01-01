import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  applyToProposal,
  assertAuthorizedPromise,
  authorizeProposalBuild,
  findProposals,
  laneHasAuthorizedPromise,
  readLaneProposals,
  setProposalPromise,
  upsertProposal,
} from "../server/proposals.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";

const home = process.env.VIBESQUAD_HOME;
const owner = { kind: "owner", id: "owner" };
const promise = {
  kind: "deliver",
  direction: "Ship",
  accountableLead: "lead",
  acceptanceScene: "Open",
  completionCondition: "Works",
  spendingLimit: { maxMinutes: 10 },
};
const source = { sourceRef: "message:rn-1/1", text: "Ship it", kind: "deliver" };

function seedAuthorized(root, baseDir, teamId, laneId, title = "Auth proposal") {
  const { proposal } = applyToProposal(teamId, laneId, { ...source, title }, owner, root, baseDir);
  setProposalPromise(teamId, laneId, proposal.id, promise, owner, root, baseDir);
  authorizeProposalBuild(teamId, laneId, { proposalId: proposal.id, revision: 2 }, owner, root, baseDir);
  return proposal.id;
}

test("subfolder checkout with .git dir or file in an ancestor is accepted by findProposals", () => {
  const root = mkdtempSync(join(home, "marker-sub-"));
  const repoRoot = join(root, "repo");
  const subDir = join(repoRoot, "apps", "web");
  const wtRoot = join(root, "wt");
  const wtSubDir = join(wtRoot, "packages", "ui");
  mkdirSync(join(repoRoot, ".git"), { recursive: true });
  mkdirSync(subDir, { recursive: true });
  mkdirSync(wtSubDir, { recursive: true });
  writeFileSync(join(wtRoot, ".git"), "gitdir: /somewhere/repo/.git/worktrees/wt\n");

  const { proposal: p1 } = upsertProposal("alpha", "web", { id: "prop-web1", title: "Web", status: "open", promise }, owner, root, subDir);
  const { proposal: p2 } = upsertProposal("alpha", "ui", { id: "prop-ui1", title: "UI", status: "open", promise }, owner, root, wtSubDir);

  const res = findProposals("alpha", [
    { laneId: "web", baseDir: subDir },
    { laneId: "ui", baseDir: wtSubDir },
    { laneId: "empty", baseDir: subDir },
  ], null, root, { skipMissingBase: true });
  assert.deepEqual(res.items.map((i) => [i.laneId, i.proposal.id]), [
    ["web", p1.id],
    ["ui", p2.id],
  ]);
  assert.equal("skippedLanes" in res, false);
});

test("symlink .git in a subfolder fails closed and does not walk past to an ancestor .git", () => {
  const root = mkdtempSync(join(home, "marker-sym-"));
  const repoRoot = join(root, "repo");
  const realGit = join(root, "real-git");
  const subDir = join(repoRoot, "sub");
  const okDir = join(repoRoot, "ok");
  mkdirSync(join(repoRoot, ".git"), { recursive: true });
  mkdirSync(realGit, { recursive: true });
  mkdirSync(subDir, { recursive: true });
  mkdirSync(okDir, { recursive: true });
  symlinkSync(realGit, join(subDir, ".git"));

  const partial = findProposals("alpha", [
    { laneId: "ok", baseDir: okDir },
    { laneId: "sym", baseDir: subDir },
  ], null, root, { skipMissingBase: true });
  assert.deepEqual(partial.items, []);
  assert.deepEqual(partial.skippedLanes, ["sym"]);

  assert.throws(
    () => findProposals("alpha", [
      { laneId: "ok", baseDir: okDir },
      { laneId: "sym", baseDir: subDir },
    ], "prop-1", root, { skipMissingBase: true }),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );
});

test("worktree .git file checkout is accepted by findProposals and assertAuthorizedPromise", () => {
  const root = mkdtempSync(join(home, "marker-wt-"));
  const wtDir = join(root, "wt");
  mkdirSync(wtDir, { recursive: true });
  writeFileSync(join(wtDir, ".git"), "gitdir: /somewhere/repo/.git/worktrees/wt\n");

  const id = seedAuthorized(root, wtDir, "alpha", "art", "WT auth");
  assert.equal(assertAuthorizedPromise("alpha", "art", id, root, wtDir).authorized, true);
  assert.equal(laneHasAuthorizedPromise(readLaneProposals("alpha", "art", root, wtDir)), true);
  const found = findProposals("alpha", [{ laneId: "art", baseDir: wtDir }], id, root);
  assert.equal(found.authorizationState, "authorized");
});

test("vanished checkout dir fails closed, is never authorized, and shows as skipped/incomplete in owner pending list", async () => {
  const root = mkdtempSync(join(home, "marker-missing-"));
  const repoRoot = join(root, "repo");
  const okDir = join(repoRoot, "ok");
  const goneDir = join(repoRoot, "gone");
  mkdirSync(join(repoRoot, ".git"), { recursive: true });
  mkdirSync(okDir, { recursive: true });
  mkdirSync(goneDir, { recursive: true });

  const id = seedAuthorized(root, goneDir, "alpha", "gone", "Vanished auth");
  upsertProposal("alpha", "ok", { id: "prop-ok1", title: "OK", status: "open", promise }, owner, root, okDir);
  assert.equal(assertAuthorizedPromise("alpha", "gone", id, root, goneDir).authorized, true);

  rmSync(goneDir, { recursive: true, force: true });

  const auth = assertAuthorizedPromise("alpha", "gone", id, root, goneDir);
  assert.equal(auth.authorized, false);
  assert.equal(auth.reason, "proposal_not_found");

  assert.throws(
    () => findProposals("alpha", [{ laneId: "gone", baseDir: goneDir }], null, root, { skipMissingBase: true }),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );
  assert.throws(
    () => findProposals("alpha", [{ laneId: "ok", baseDir: okDir }, { laneId: "gone", baseDir: goneDir }], "prop-ok1", root, { skipMissingBase: true }),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );

  // Owner pending HTTP list skips the vanished lane and reports complete: false + skippedLanes.
  const devices = [{
    id: "owner",
    role: "owner",
    allowedTeams: ["alpha"],
    tokenHash: createHash("sha256").update("fixture-marker-owner").digest("hex"),
  }];
  writeFileSync(join(home, "devices.json"), JSON.stringify({ devices }));
  const teamsFile = join(root, "teams.json");
  const prevTeamsFile = process.env.VIBESQUAD_TEAMS_FILE;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  writeFileSync(teamsFile, JSON.stringify({
    teams: [{ id: "alpha", name: "Alpha", paths: [okDir], lanes: [{ id: "ok", paths: [okDir] }, { id: "gone", paths: [goneDir] }] }],
  }));
  try {
    const api = createVibesquadMiddleware(root, { verifyAgent: async () => null });
    const get = async (query) => {
      const req = {
        url: "/__vibesquad/proposals/find?" + query,
        method: "GET",
        headers: { host: "localhost", "x-vs-device-token": "fixture-marker-owner" },
        socket: { localAddress: "127.0.0.1" },
      };
      const res = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
      await api(req, res, () => assert.fail("route fell through"));
      return res;
    };
    const pendingRes = await get("teamId=alpha&pending=1");
    assert.equal(pendingRes.statusCode, 200);
    assert.equal(pendingRes.body.ok, true);
    assert.equal(pendingRes.body.complete, false);
    assert.deepEqual(pendingRes.body.skippedLanes, ["gone"]);
    assert.deepEqual(pendingRes.body.items.map((i) => [i.laneId, i.proposal.id]), [["ok", "prop-ok1"]]);

    const explicitRes = await get("teamId=alpha&proposalId=prop-ok1");
    assert.equal(explicitRes.statusCode, 409);
    assert.equal(explicitRes.body.code, "PROPOSALS_UNREADABLE");
  } finally {
    if (prevTeamsFile === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = prevTeamsFile;
  }
});

test("unreadable proposals file (parse error and permission error) fails closed everywhere", (t) => {
  const root = mkdtempSync(join(home, "marker-unreadable-"));
  const repoDir = join(root, "repo");
  mkdirSync(join(repoDir, ".git"), { recursive: true });
  const laneDir = join(repoDir, "docs", "lanes", "art");
  mkdirSync(laneDir, { recursive: true });
  const file = join(laneDir, "PROPOSALS.json");

  writeFileSync(file, "{not-json");
  assert.equal(readLaneProposals("alpha", "art", root, repoDir).unreadable, true);
  const badJsonAuth = assertAuthorizedPromise("alpha", "art", "prop-1", root, repoDir);
  assert.equal(badJsonAuth.authorized, false);
  assert.equal(badJsonAuth.reason, "store_unreadable");
  assert.throws(
    () => findProposals("alpha", [{ laneId: "art", baseDir: repoDir }], null, root, { skipMissingBase: true }),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );

  // Permission error (skipped when running as root, since root bypasses chmod 000).
  if (typeof process.getuid === "function" && process.getuid() === 0) return;
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, laneId: "art", updatedAt: "", proposals: [] }));
  chmodSync(file, 0o000);
  t.after(() => chmodSync(file, 0o600));
  assert.equal(readLaneProposals("alpha", "art", root, repoDir).unreadable, true);
  const eaccesAuth = assertAuthorizedPromise("alpha", "art", "prop-1", root, repoDir);
  assert.equal(eaccesAuth.authorized, false);
  assert.equal(eaccesAuth.reason, "store_unreadable");
  assert.throws(
    () => findProposals("alpha", [{ laneId: "art", baseDir: repoDir }], null, root, { skipMissingBase: true }),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );
});

test("normal Apply and authorize succeed on a non-git checkout via readLaneProposals and assertAuthorizedPromise", () => {
  const root = mkdtempSync(join(home, "marker-nongit-"));
  const id = seedAuthorized(root, undefined, "alpha", "art", "Non-git auth");
  const auth = assertAuthorizedPromise("alpha", "art", id, root);
  assert.equal(auth.authorized, true);
  assert.equal(auth.promiseId, id);
  assert.equal(laneHasAuthorizedPromise(readLaneProposals("alpha", "art", root)), true);
});

test("M1 (idea-4924): lookup by ID permits real proposals in registered non-Git projects while preserving auth, path checks, and missing-checkout fail-closed", async (t) => {
  const root = mkdtempSync(join(home, "marker-nongit-id-"));
  const nonGitDir = join(root, "non-git-proj");
  const otherEmptyDir = join(root, "other-empty-mount");
  const gitDir = join(root, "git-proj");
  mkdirSync(nonGitDir, { recursive: true });
  mkdirSync(otherEmptyDir, { recursive: true });
  mkdirSync(join(gitDir, ".git"), { recursive: true });

  const authId = seedAuthorized(root, nonGitDir, "alpha", "art", "Non-git authorized");
  upsertProposal("alpha", "gitlane", { id: "prop-git-1", title: "Git pending", status: "open", promise }, owner, root, gitDir);

  // Direct lookup by ID succeeds on single-lane and multi-lane non-Git projects (regardless of lane order).
  const single = findProposals("alpha", [{ laneId: "art", baseDir: nonGitDir }], authId, root);
  assert.equal(single.laneId, "art");
  assert.equal(single.proposal.id, authId);
  assert.equal(single.authorizationState, "authorized");

  for (const laneOrder of [
    [{ laneId: "empty", baseDir: nonGitDir }, { laneId: "art", baseDir: nonGitDir }],
    [{ laneId: "art", baseDir: nonGitDir }, { laneId: "empty", baseDir: nonGitDir }],
  ]) {
    const multi = findProposals("alpha", laneOrder, authId, root);
    assert.equal(multi.laneId, "art");
    assert.equal(multi.proposal.id, authId);
    assert.equal(multi.authorizationState, "authorized");
    assert.throws(
      () => findProposals("alpha", laneOrder, "prop-missing", root),
      (err) => err.statusCode === 404 && err.code === "PROPOSAL_NOT_FOUND",
    );
  }

  // Empty non-Git directory (no PROPOSALS.json in any lane) NEVER counts as empty complete or 404.
  assert.throws(
    () => findProposals("alpha", [{ laneId: "empty", baseDir: otherEmptyDir }], "prop-missing", root),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );
  // Real non-Git lane paired with a separate empty mount-point directory fails closed on lookup by ID.
  assert.throws(
    () => findProposals("alpha", [
      { laneId: "art", baseDir: nonGitDir },
      { laneId: "mount", baseDir: otherEmptyDir },
    ], authId, root),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );
  // Owner pending list aligns with ID lookup for verified non-Git checkouts, while unverified empty non-Git dirs stay partial / fail-closed.
  const alignedPending = findProposals("alpha", [
    { laneId: "gitlane", baseDir: gitDir },
    { laneId: "art", baseDir: nonGitDir },
  ], null, root, { skipMissingBase: true });
  assert.deepEqual(alignedPending.items.map((i) => [i.laneId, i.proposal.id]), [["gitlane", "prop-git-1"]]);
  assert.equal("skippedLanes" in alignedPending, false);
  const partialEmptyMount = findProposals("alpha", [
    { laneId: "gitlane", baseDir: gitDir },
    { laneId: "mount", baseDir: otherEmptyDir },
  ], null, root, { skipMissingBase: true });
  assert.deepEqual(partialEmptyMount.items.map((i) => [i.laneId, i.proposal.id]), [["gitlane", "prop-git-1"]]);
  assert.deepEqual(partialEmptyMount.skippedLanes, ["mount"]);
  assert.throws(
    () => findProposals("alpha", [{ laneId: "mount", baseDir: otherEmptyDir }], null, root, { skipMissingBase: true }),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );

  // HTTP /__vibesquad/proposals/find enforces owner/agent authorization on registered non-Git projects.
  const devices = [
    { id: "owner", role: "owner", allowedTeams: ["alpha"], tokenHash: createHash("sha256").update("fixture-m1-owner").digest("hex") },
    { id: "tester", role: "bug-tester", allowedTeams: ["alpha"], tokenHash: createHash("sha256").update("fixture-m1-tester").digest("hex") },
  ];
  writeFileSync(join(home, "devices.json"), JSON.stringify({ devices }));
  const teamsFile = join(root, "teams.json");
  const prevTeamsFile = process.env.VIBESQUAD_TEAMS_FILE;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  t.after(() => {
    if (prevTeamsFile === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = prevTeamsFile;
  });
  writeFileSync(teamsFile, JSON.stringify({
    teams: [{
      id: "alpha",
      name: "Alpha",
      paths: [nonGitDir],
      lanes: [{ id: "empty" }, { id: "art" }],
    }],
  }));
  const agents = {
    "art-lead": { team: "alpha", lane: "art", role: "lead" },
    "empty-lead": { team: "alpha", lane: "empty", role: "lead" },
    "art-worker": { team: "alpha", lane: "art", role: "worker" },
    "beta-lead": { team: "beta", lane: "art", role: "lead" },
  };
  const api = createVibesquadMiddleware(root, {
    verifyAgent: async ({ id, token }) => token === "good" && agents[id] ? { id, ...agents[id] } : null,
  });
  const get = async (query, headers) => {
    const req = {
      url: "/__vibesquad/proposals/find?" + query,
      method: "GET",
      headers: { host: "localhost", ...headers },
      socket: { localAddress: "127.0.0.1" },
    };
    const res = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
    await api(req, res, () => assert.fail("route fell through"));
    return res;
  };
  const ownerHeaders = { "x-vs-device-token": "fixture-m1-owner" };
  const testerHeaders = { "x-vs-device-token": "fixture-m1-tester" };
  const agentHeaders = (id) => ({ "x-vs-agent-id": id, "x-vs-agent-token": "good" });

  const ownerRes = await get(`teamId=alpha&proposalId=${authId}`, ownerHeaders);
  assert.equal(ownerRes.statusCode, 200);
  assert.equal(ownerRes.body.ok, true);
  assert.equal(ownerRes.body.laneId, "art");
  assert.equal(ownerRes.body.proposal.id, authId);
  assert.equal(ownerRes.body.authorizationState, "authorized");

  const leadRes = await get(`teamId=alpha&proposalId=${authId}`, agentHeaders("art-lead"));
  assert.equal(leadRes.statusCode, 200);
  assert.equal(leadRes.body.laneId, "art");
  assert.equal(leadRes.body.proposal.id, authId);

  // Unauthorized callers are rejected (403); wrong-lane lead cannot see art's proposal (409 because empty lane has no doc).
  for (const headers of [{}, testerHeaders, agentHeaders("art-worker"), agentHeaders("beta-lead")]) {
    const forbidden = await get(`teamId=alpha&proposalId=${authId}`, headers);
    assert.equal(forbidden.statusCode, 403);
  }
  const wrongLane = await get(`teamId=alpha&proposalId=${authId}`, agentHeaders("empty-lead"));
  assert.equal(wrongLane.statusCode, 409);
  assert.equal(wrongLane.body.code, "PROPOSALS_UNREADABLE");

  // Duplicate ID across lanes in a non-Git project fails closed with 409 PROPOSAL_AMBIGUOUS.
  upsertProposal("alpha", "dup", { id: authId, title: "Dup", status: "open", promise }, owner, root, nonGitDir);
  assert.throws(
    () => findProposals("alpha", [
      { laneId: "art", baseDir: nonGitDir },
      { laneId: "dup", baseDir: nonGitDir },
    ], authId, root),
    (err) => err.statusCode === 409 && err.code === "PROPOSAL_AMBIGUOUS",
  );
});

test("M1 (idea-4924): non-Git lookup by ID fails closed on symlink paths, symlink .git, corrupt/unreadable files, non-file artifacts, and TOCTOU removal", async (t) => {
  const root = mkdtempSync(join(home, "marker-nongit-neg-"));

  // 1. Symlink PROPOSALS.json fails closed.
  const symFileProj = join(root, "sym-file-proj");
  const outsideFile = join(root, "outside-proposals.json");
  const symLaneDir = join(symFileProj, "docs", "lanes", "art");
  mkdirSync(symLaneDir, { recursive: true });
  writeFileSync(outsideFile, JSON.stringify({
    schemaVersion: 1,
    laneId: "art",
    updatedAt: "2027-01-01T00:00:00.000Z",
    proposals: [{
      id: "prop-sym1",
      title: "Symlinked",
      summary: "",
      status: "open",
      revision: 1,
      author: owner,
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
      comparisons: [],
      assumptions: [],
      dissents: [],
      choices: [],
      refs: [],
    }],
  }));
  symlinkSync(outsideFile, join(symLaneDir, "PROPOSALS.json"));
  assert.throws(
    () => findProposals("alpha", [{ laneId: "art", baseDir: symFileProj }], "prop-sym1", root),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );

  // 2. Symlink lane directory (even with no PROPOSALS.json inside) fails closed alongside a valid non-Git lane.
  const symDirProj = join(root, "sym-dir-proj");
  const outsideDir = join(root, "outside-lane");
  mkdirSync(symDirProj, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const validId = seedAuthorized(root, symDirProj, "alpha", "art", "Valid non-git");
  symlinkSync(outsideDir, join(symDirProj, "docs", "lanes", "sneaky"));
  assert.throws(
    () => findProposals("alpha", [
      { laneId: "art", baseDir: symDirProj },
      { laneId: "sneaky", baseDir: symDirProj },
    ], validId, root),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );

  // 3. Symlink .git fails closed even when PROPOSALS.json is valid.
  const symGitProj = join(root, "sym-git-proj");
  const realGit = join(root, "real-git");
  mkdirSync(symGitProj, { recursive: true });
  mkdirSync(realGit, { recursive: true });
  const symGitId = seedAuthorized(root, symGitProj, "alpha", "art", "Symlink git");
  symlinkSync(realGit, join(symGitProj, ".git"));
  assert.throws(
    () => findProposals("alpha", [{ laneId: "art", baseDir: symGitProj }], symGitId, root),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );

  // 4. Non-file (directory) PROPOSALS.json and corrupt JSON in another lane fail closed.
  const badProj = join(root, "bad-proj");
  mkdirSync(badProj, { recursive: true });
  const badOkId = seedAuthorized(root, badProj, "alpha", "art", "Healthy lane");
  mkdirSync(join(badProj, "docs", "lanes", "dirfile", "PROPOSALS.json"), { recursive: true });
  assert.throws(
    () => findProposals("alpha", [
      { laneId: "art", baseDir: badProj },
      { laneId: "dirfile", baseDir: badProj },
    ], badOkId, root),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );
  mkdirSync(join(badProj, "docs", "lanes", "corrupt"), { recursive: true });
  writeFileSync(join(badProj, "docs", "lanes", "corrupt", "PROPOSALS.json"), "{bad-json");
  assert.throws(
    () => findProposals("alpha", [
      { laneId: "art", baseDir: badProj },
      { laneId: "corrupt", baseDir: badProj },
    ], badOkId, root),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );

  // 5. Permission error on a non-Git lane fails closed.
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    const eaccesFile = join(badProj, "docs", "lanes", "corrupt", "PROPOSALS.json");
    writeFileSync(eaccesFile, JSON.stringify({
      schemaVersion: 1,
      laneId: "corrupt",
      updatedAt: "2027-01-01T00:00:00.000Z",
      proposals: [],
    }));
    chmodSync(eaccesFile, 0o000);
    t.after(() => chmodSync(eaccesFile, 0o600));
    assert.throws(
      () => findProposals("alpha", [
        { laneId: "art", baseDir: badProj },
        { laneId: "corrupt", baseDir: badProj },
      ], badOkId, root),
      (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
    );
  }

  // 6. TOCTOU: symlink .git appearing during read of a non-Git proposal fails closed.
  const raceProj = join(root, "race-proj");
  mkdirSync(raceProj, { recursive: true });
  const raceId = seedAuthorized(root, raceProj, "alpha", "art", "Race non-git");
  const fsMod = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const origReadFileSync = fsMod.default.readFileSync;
  let racedOnce = false;
  fsMod.default.readFileSync = (path, ...args) => {
    const out = origReadFileSync(path, ...args);
    if (!racedOnce && String(path).endsWith(join("race-proj", "docs", "lanes", "art", "PROPOSALS.json"))) {
      racedOnce = true;
      symlinkSync(realGit, join(raceProj, ".git"));
    }
    return out;
  };
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => findProposals("alpha", [{ laneId: "art", baseDir: raceProj }], raceId, root),
      (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
    );
    assert.equal(racedOnce, true);
  } finally {
    fsMod.default.readFileSync = origReadFileSync;
    syncBuiltinESMExports();
  }
});

test("M1 (idea-4938): owner pending list aligns registered non-Git projects with valid PROPOSALS.json while preserving auth, checkout identity, mixed partial-list, and fail-closed checks", async (t) => {
  const root = mkdtempSync(join(home, "marker-nongit-pending-"));
  const nonGitDir = join(root, "non-git-proj");
  const nonGitSubDir = join(nonGitDir, "sub");
  const otherEmptyDir = join(root, "other-empty-mount");
  const gitDir = join(root, "git-proj");
  const goneDir = join(root, "gone-proj");
  mkdirSync(nonGitSubDir, { recursive: true });
  mkdirSync(otherEmptyDir, { recursive: true });
  mkdirSync(join(gitDir, ".git"), { recursive: true });

  seedAuthorized(root, nonGitDir, "alpha", "art", "Non-git authorized");
  upsertProposal("alpha", "art", { id: "prop-ng-open", title: "Non-git pending", status: "open", promise }, owner, root, nonGitDir);
  upsertProposal("alpha", "gitlane", { id: "prop-git-open", title: "Git pending", status: "open", promise }, owner, root, gitDir);

  // Direct findProposals: multi-lane non-Git (regardless of lane order) returns complete pending list.
  for (const laneOrder of [
    [{ laneId: "empty", baseDir: nonGitDir }, { laneId: "art", baseDir: nonGitDir }],
    [{ laneId: "art", baseDir: nonGitDir }, { laneId: "empty", baseDir: nonGitDir }],
  ]) {
    const res = findProposals("alpha", laneOrder, null, root, { skipMissingBase: true });
    assert.deepEqual(res.items.map((i) => [i.laneId, i.proposal.id]), [["art", "prop-ng-open"]]);
    assert.equal("skippedLanes" in res, false);
  }

  // Non-Git subfolder with no PROPOSALS.json does not inherit checkout identity from parent nonGitDir.
  const subPartial = findProposals("alpha", [
    { laneId: "art", baseDir: nonGitDir },
    { laneId: "sub", baseDir: nonGitSubDir },
  ], null, root, { skipMissingBase: true });
  assert.deepEqual(subPartial.items.map((i) => [i.laneId, i.proposal.id]), [["art", "prop-ng-open"]]);
  assert.deepEqual(subPartial.skippedLanes, ["sub"]);

  // Verified non-Git + separate empty mount-point directory returns partial list (never complete).
  const ngPlusEmpty = findProposals("alpha", [
    { laneId: "art", baseDir: nonGitDir },
    { laneId: "mount", baseDir: otherEmptyDir },
  ], null, root, { skipMissingBase: true });
  assert.deepEqual(ngPlusEmpty.items.map((i) => [i.laneId, i.proposal.id]), [["art", "prop-ng-open"]]);
  assert.deepEqual(ngPlusEmpty.skippedLanes, ["mount"]);

  // Mixed Git + registered non-Git returns both pending items with no skippedLanes.
  const mixedComplete = findProposals("alpha", [
    { laneId: "gitlane", baseDir: gitDir },
    { laneId: "empty", baseDir: nonGitDir },
    { laneId: "art", baseDir: nonGitDir },
  ], null, root, { skipMissingBase: true });
  assert.deepEqual(mixedComplete.items.map((i) => [i.laneId, i.proposal.id]), [
    ["gitlane", "prop-git-open"],
    ["art", "prop-ng-open"],
  ]);
  assert.equal("skippedLanes" in mixedComplete, false);

  // HTTP /__vibesquad/proposals/find?teamId=...&pending=1 checks.
  const devices = [
    { id: "owner", role: "owner", allowedTeams: ["alpha", "mixed", "emptyproj", "unreg"], tokenHash: createHash("sha256").update("fixture-4938-owner").digest("hex") },
    { id: "tester", role: "bug-tester", allowedTeams: ["alpha"], tokenHash: createHash("sha256").update("fixture-4938-tester").digest("hex") },
  ];
  writeFileSync(join(home, "devices.json"), JSON.stringify({ devices }));
  const teamsFile = join(root, "teams.json");
  const prevTeamsFile = process.env.VIBESQUAD_TEAMS_FILE;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  t.after(() => {
    if (prevTeamsFile === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = prevTeamsFile;
  });

  // Also seed a valid PROPOSALS.json directly inside non-Git rootDir to prove unregistered fallback stays fail-closed.
  upsertProposal("unreg", "art", { id: "prop-unreg-1", title: "Unregistered fallback", status: "open", promise }, owner, root, root);

  const saveTeams = (teams) => writeFileSync(teamsFile, JSON.stringify({ teams }));
  saveTeams([
    {
      id: "alpha",
      name: "Alpha",
      paths: [nonGitDir],
      lanes: [{ id: "empty" }, { id: "art" }],
    },
    {
      id: "mixed",
      name: "Mixed",
      paths: [gitDir],
      lanes: [
        { id: "gitlane", paths: [gitDir] },
        { id: "empty", paths: [nonGitDir] },
        { id: "art", paths: [nonGitDir] },
      ],
    },
    {
      id: "emptyproj",
      name: "EmptyProj",
      paths: [otherEmptyDir],
      lanes: [{ id: "empty" }],
    },
    {
      id: "unreg",
      name: "Unregistered",
      lanes: [{ id: "art" }],
    },
  ]);

  const agents = {
    "art-lead": { team: "alpha", lane: "art", role: "lead" },
    "art-buddy": { team: "alpha", lane: "art", role: "brainstorm" },
    "art-worker": { team: "alpha", lane: "art", role: "worker" },
    "beta-lead": { team: "beta", lane: "art", role: "lead" },
  };
  const api = createVibesquadMiddleware(root, {
    verifyAgent: async ({ id, token }) => token === "good" && agents[id] ? { id, ...agents[id] } : null,
  });
  const get = async (query, headers) => {
    const req = {
      url: "/__vibesquad/proposals/find?" + query,
      method: "GET",
      headers: { host: "localhost", ...headers },
      socket: { localAddress: "127.0.0.1" },
    };
    const res = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
    await api(req, res, () => assert.fail("route fell through"));
    return res;
  };
  const ownerHeaders = { "x-vs-device-token": "fixture-4938-owner" };
  const testerHeaders = { "x-vs-device-token": "fixture-4938-tester" };
  const agentHeaders = (id) => ({ "x-vs-agent-id": id, "x-vs-agent-token": "good" });

  // 1. Registered non-Git project returns complete: true with pending item.
  const ngPending = await get("teamId=alpha&pending=1", ownerHeaders);
  assert.equal(ngPending.statusCode, 200);
  assert.equal(ngPending.body.ok, true);
  assert.equal(ngPending.body.complete, true);
  assert.equal("skippedLanes" in ngPending.body, false);
  assert.deepEqual(ngPending.body.items.map((i) => [i.laneId, i.proposal.id]), [["art", "prop-ng-open"]]);

  // 2. Mixed Git + registered non-Git project returns complete: true with both items.
  const mixedRes = await get("teamId=mixed&pending=1", ownerHeaders);
  assert.equal(mixedRes.statusCode, 200);
  assert.equal(mixedRes.body.ok, true);
  assert.equal(mixedRes.body.complete, true);
  assert.equal("skippedLanes" in mixedRes.body, false);
  assert.deepEqual(mixedRes.body.items.map((i) => [i.laneId, i.proposal.id]), [
    ["gitlane", "prop-git-open"],
    ["art", "prop-ng-open"],
  ]);

  // 3. Mixed Git + registered non-Git + offline/empty-mount lanes returns partial complete: false + skippedLanes.
  saveTeams([
    {
      id: "mixed",
      name: "Mixed",
      paths: [gitDir],
      lanes: [
        { id: "gitlane", paths: [gitDir] },
        { id: "art", paths: [nonGitDir] },
        { id: "mount", paths: [otherEmptyDir] },
        { id: "gone", paths: [goneDir] },
      ],
    },
    { id: "alpha", name: "Alpha", paths: [nonGitDir], lanes: [{ id: "empty" }, { id: "art" }] },
    { id: "emptyproj", name: "EmptyProj", paths: [otherEmptyDir], lanes: [{ id: "empty" }] },
    { id: "unreg", name: "Unregistered", lanes: [{ id: "art" }] },
  ]);
  const mixedPartial = await get("teamId=mixed&pending=1", ownerHeaders);
  assert.equal(mixedPartial.statusCode, 200);
  assert.equal(mixedPartial.body.ok, true);
  assert.equal(mixedPartial.body.complete, false);
  assert.deepEqual(mixedPartial.body.items.map((i) => [i.laneId, i.proposal.id]), [
    ["gitlane", "prop-git-open"],
    ["art", "prop-ng-open"],
  ]);
  assert.deepEqual(mixedPartial.body.skippedLanes.sort(), ["gone", "mount"]);

  // 4. Empty registered non-Git directory fails closed with 409 PROPOSALS_UNREADABLE.
  const emptyRes = await get("teamId=emptyproj&pending=1", ownerHeaders);
  assert.equal(emptyRes.statusCode, 409);
  assert.equal(emptyRes.body.code, "PROPOSALS_UNREADABLE");

  // 5. Unregistered Squad falling back to non-Git rootDir stays fail-closed for both pending=1 and proposalId.
  for (const q of ["teamId=unreg&pending=1", "teamId=unreg&proposalId=prop-unreg-1"]) {
    const unregRes = await get(q, ownerHeaders);
    assert.equal(unregRes.statusCode, 409);
    assert.equal(unregRes.body.code, "PROPOSALS_UNREADABLE");
  }

  // 6. Authorization & visibility preserved on pending=1.
  for (const headers of [{}, testerHeaders, agentHeaders("art-worker"), agentHeaders("beta-lead")]) {
    const forbidden = await get("teamId=alpha&pending=1", headers);
    assert.equal(forbidden.statusCode, 403);
  }
  for (const id of ["art-lead", "art-buddy"]) {
    const agentPending = await get("teamId=alpha&pending=1", agentHeaders(id));
    assert.equal(agentPending.statusCode, 409);
    assert.equal(agentPending.body.code, "PROPOSALS_UNREADABLE");
  }

  // 7. Duplicate proposal ID across Git and non-Git lanes fails closed with 409 PROPOSAL_AMBIGUOUS.
  upsertProposal("mixed", "dup", { id: "prop-git-open", title: "Dup in non-git", status: "open", promise }, owner, root, nonGitDir);
  assert.throws(
    () => findProposals("mixed", [
      { laneId: "gitlane", baseDir: gitDir },
      { laneId: "dup", baseDir: nonGitDir },
    ], null, root, { skipMissingBase: true }),
    (err) => err.statusCode === 409 && err.code === "PROPOSAL_AMBIGUOUS",
  );

  // 8. Corrupt JSON in a non-Git lane fails closed (never skipped) even when mixed with a healthy Git lane.
  const corruptDir = join(nonGitDir, "docs", "lanes", "corrupt");
  mkdirSync(corruptDir, { recursive: true });
  writeFileSync(join(corruptDir, "PROPOSALS.json"), "{bad-json");
  assert.throws(
    () => findProposals("mixed", [
      { laneId: "gitlane", baseDir: gitDir },
      { laneId: "corrupt", baseDir: nonGitDir },
    ], null, root, { skipMissingBase: true }),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );
});
