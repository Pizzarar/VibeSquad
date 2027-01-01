import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findProposals, readLaneProposals, upsertProposal } from "../server/proposals.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";

const home = process.env.VIBESQUAD_HOME;
const owner = { kind: "owner", id: "owner" };
const promise = { kind: "explore", curiosity: "Which layout?", experiment: "Compare two", spendingLimit: { maxUnits: 1 } };
const devices = [{
  id: "owner",
  role: "owner",
  allowedTeams: ["alpha", "beta"],
  tokenHash: createHash("sha256").update("fixture-device-owner").digest("hex"),
}];
writeFileSync(join(home, "devices.json"), JSON.stringify({ devices }));
const paired = { "x-vs-device-token": "fixture-device-owner" };
const agent = (id) => ({ "x-vs-agent-id": id, "x-vs-agent-token": "good" });
const agents = {
  "alpha-good": { team: "alpha", lane: "good", role: "lead" },
  "alpha-bad": { team: "alpha", lane: "bad", role: "lead" },
  "beta-lead": { team: "beta", lane: "other", role: "lead" },
};

function fixture({ allBad = false, withBadLane = true } = {}) {
  const root = mkdtempSync(join(home, "find-query-"));
  const goodDir = join(root, "good-project");
  const missingDir = join(root, "does-not-exist");
  const betaDir = join(root, "beta-project");
  mkdirSync(goodDir);
  mkdirSync(join(goodDir, ".git"));
  mkdirSync(betaDir);
  mkdirSync(join(betaDir, ".git"));

  const alphaLanes = allBad
    ? [{ id: "bad", paths: [missingDir] }]
    : withBadLane
      ? [{ id: "good", paths: [goodDir] }, { id: "bad", paths: [missingDir] }]
      : [{ id: "good", paths: [goodDir] }];

  const teams = [
    { id: "alpha", name: "Alpha", paths: [goodDir], lanes: alphaLanes },
    { id: "beta", name: "Beta", paths: [betaDir], lanes: [{ id: "other", paths: [betaDir] }] },
  ];
  process.env.VIBESQUAD_TEAMS_FILE = join(root, "teams.json");
  writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({ teams }));

  const api = createVibesquadMiddleware(root, {
    verifyAgent: async ({ id, token }) => token === "good" && agents[id] ? { id, ...agents[id] } : null,
  });
  async function request(query, status = 200, headers = paired) {
    const req = {
      url: "/__vibesquad/proposals/find?" + query,
      method: "GET",
      headers: { host: "localhost", ...headers },
      socket: { localAddress: "127.0.0.1" },
    };
    const res = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
    await api(req, res, () => assert.fail("route fell through"));
    assert.equal(res.statusCode, status, `GET ?${query} ${JSON.stringify(res.body)}`);
    return res.body;
  }

  function seedPending(lane, id, { team = "alpha", baseDir = team === "beta" ? betaDir : goodDir } = {}) {
    return upsertProposal(team, lane, { id, title: id, status: "open", promise }, owner, root, baseDir);
  }

  return { root, missingDir, request, seedPending };
}

function assertNoHostPaths(body, root) {
  const raw = JSON.stringify(body);
  assert.equal(raw.includes(root), false, `response leaked rootDir: ${raw}`);
  assert.equal(raw.includes("does-not-exist"), false, `response leaked missing dir: ${raw}`);
  assert.equal(/\/home\/|\/Users\/|[A-Za-z]:\\/.test(raw), false, `response leaked host path: ${raw}`);
}

test("mixed lanes: query validation stays 400, pending=1 returns partial items + complete:false + skippedLanes without paths", async () => {
  const { root, request, seedPending } = fixture();
  seedPending("good", "prop-good1");
  seedPending("other", "prop-beta-secret", { team: "beta" });

  await request("team=alpha&pending=1", 400);
  await request("teamId=alpha&proposalId=../bad", 400);

  const body = await request("teamId=alpha&pending=1", 200);
  assert.equal(body.ok, true);
  assert.equal(body.complete, false);
  assert.deepEqual(body.skippedLanes, ["bad"]);
  assert.deepEqual(body.items.map((item) => [item.laneId, item.proposal.id]), [["good", "prop-good1"]]);
  assertNoHostPaths(body, root);

  // Explicit proposalId lookup remains fail-closed when any lane checkout is unresolvable.
  const lookup = await request("teamId=alpha&proposalId=prop-good1", 409);
  assert.equal(lookup.code, "PROPOSALS_UNREADABLE");
  assertNoHostPaths(lookup, root);
});

test("all lanes missing: pending=1 fails closed with 409 PROPOSALS_UNREADABLE and no host path", async () => {
  const { root, request } = fixture({ allBad: true });
  const body = await request("teamId=alpha&pending=1", 409);
  assert.equal(body.ok, false);
  assert.equal(body.code, "PROPOSALS_UNREADABLE");
  assertNoHostPaths(body, root);
});

test("scope isolation: other team lanes/proposals never appear and cross-scope lookups refuse", async () => {
  const { root, request, seedPending } = fixture();
  seedPending("good", "prop-alpha-1");
  seedPending("other", "prop-beta-1", { team: "beta" });

  // Owner pending=1 on alpha excludes beta's lane & proposal.
  const alphaPending = await request("teamId=alpha&pending=1", 200);
  assert.deepEqual(alphaPending.items.map((i) => i.proposal.id), ["prop-alpha-1"]);
  assert.deepEqual(alphaPending.skippedLanes, ["bad"]);
  assert.equal(alphaPending.items.some((i) => i.laneId === "other"), false);

  // Agent bound to alpha/bad fails closed on its own missing lane.
  const badAgent = await request("teamId=alpha&pending=1", 409, agent("alpha-bad"));
  assert.equal(badAgent.code, "PROPOSALS_UNREADABLE");
  assertNoHostPaths(badAgent, root);

  // Agent bound to alpha/good cannot query beta or read alpha/bad or beta proposalId.
  await request("teamId=beta&pending=1", 403, agent("alpha-good"));
  await request("teamId=beta&proposalId=prop-beta-1", 403, agent("alpha-good"));
  await request("teamId=alpha&proposalId=prop-beta-1", 404, agent("alpha-good"));

  // Owner explicit lookup for beta proposal under alpha team still fails closed (409 while bad lane missing, 404 on beta's healthy lane).
  await request("teamId=alpha&proposalId=prop-beta-1", 409);
  await request("teamId=beta&proposalId=prop-alpha-1", 404);
});

test("recovery: when the missing lane returns, pending=1 reports complete:true and clears skippedLanes", async () => {
  const { root, missingDir, request, seedPending } = fixture();
  seedPending("good", "prop-good1");

  const incomplete = await request("teamId=alpha&pending=1", 200);
  assert.equal(incomplete.complete, false);
  assert.deepEqual(incomplete.skippedLanes, ["bad"]);
  assertNoHostPaths(incomplete, root);

  // Restore missing lane directory (with .git marker) and add a pending proposal in it.
  mkdirSync(join(missingDir, ".git"), { recursive: true });
  seedPending("bad", "prop-bad-recovered", { baseDir: missingDir });

  const recovered = await request("teamId=alpha&pending=1", 200);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.complete, true);
  assert.equal("skippedLanes" in recovered, false);
  assert.deepEqual(
    recovered.items.map((i) => [i.laneId, i.proposal.id]),
    [["good", "prop-good1"], ["bad", "prop-bad-recovered"]],
  );
  assertNoHostPaths(recovered, root);
});

test("L1: malformed registry lane id fails 409 before resolving any earlier lane checkout", async (t) => {
  const root = mkdtempSync(join(home, "find-l1-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "find-l1-outside-"));
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
  const teams = [
    { id: "alpha", name: "Alpha", paths: [outsideDir], lanes: [{ id: "good", paths: [outsideDir] }, { id: "../bad", paths: [outsideDir] }] },
  ];
  process.env.VIBESQUAD_TEAMS_FILE = join(root, "teams.json");
  writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({ teams }));

  const api = createVibesquadMiddleware(root, { verifyAgent: async () => null });
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const req = {
      url: "/__vibesquad/proposals/find?teamId=alpha&pending=1",
      method: "GET",
      headers: { host: "localhost", ...paired },
      socket: { localAddress: "127.0.0.1" },
    };
    const res = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
    await api(req, res, () => assert.fail("route fell through"));
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, "PROPOSALS_UNREADABLE");
    assertNoHostPaths(res.body, root);
    assert.equal(res.body.error.includes(outsideDir), false);
    assert.deepEqual(warnings, [], "no checkout resolution or fs probe warning should fire before lane id validation");
  } finally {
    console.warn = origWarn;
  }
});

test("L2: missing checkout base is distinct from missing artifact inside an existing checkout", async () => {
  const root = mkdtempSync(join(home, "find-l2-"));
  const goodDir = join(root, "good-project");
  const goneDir = join(root, "disappeared-after-resolve");
  mkdirSync(join(goodDir, ".git"), { recursive: true });
  upsertProposal("alpha", "good", { id: "prop-good1", title: "Good", status: "open", promise }, owner, root, goodDir);

  // readLaneProposals keeps base behavior (ENOENT is an empty doc, no checkout marker required).
  const missingArtifact = readLaneProposals("alpha", "empty-lane", root, goodDir);
  assert.equal(missingArtifact.unreadable, undefined);
  assert.deepEqual(missingArtifact.proposals, []);
  const goneRead = readLaneProposals("alpha", "gone", root, goneDir);
  assert.equal(goneRead.unreadable, undefined);
  assert.deepEqual(goneRead.proposals, []);

  // findProposals skips disappeared checkout when skipMissingBase=true and reports skippedLanes.
  const partial = findProposals("alpha", [
    { laneId: "good", baseDir: goodDir },
    { laneId: "gone", baseDir: goneDir },
  ], null, root, { skipMissingBase: true });
  assert.deepEqual(partial.items.map((i) => [i.laneId, i.proposal.id]), [["good", "prop-good1"]]);
  assert.deepEqual(partial.skippedLanes, ["gone"]);

  // Explicit lookup or skipMissingBase=false still fails closed with 409 PROPOSALS_UNREADABLE.
  assert.throws(
    () => findProposals("alpha", [{ laneId: "good", baseDir: goodDir }, { laneId: "gone", baseDir: goneDir }], null, root),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );
  assert.throws(
    () => findProposals("alpha", [{ laneId: "good", baseDir: goodDir }, { laneId: "gone", baseDir: goneDir }], "prop-good1", root, { skipMissingBase: true }),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );
  assert.throws(
    () => findProposals("alpha", [{ laneId: "gone", baseDir: goneDir }], null, root, { skipMissingBase: true }),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE",
  );
  // Confirm handleProposalsFind returns complete:true when checkout exists without PROPOSALS.json.
  const teams = [
    { id: "alpha", name: "Alpha", paths: [goodDir], lanes: [{ id: "good", paths: [goodDir] }, { id: "no-doc", paths: [goodDir] }] },
  ];
  process.env.VIBESQUAD_TEAMS_FILE = join(root, "teams.json");
  writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({ teams }));
  const api = createVibesquadMiddleware(root, { verifyAgent: async () => null });
  const req = {
    url: "/__vibesquad/proposals/find?teamId=alpha&pending=1",
    method: "GET",
    headers: { host: "localhost", ...paired },
    socket: { localAddress: "127.0.0.1" },
  };
  const res = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
  await api(req, res, () => assert.fail("route fell through"));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.complete, true);
  assert.equal("skippedLanes" in res.body, false);
});

test("L3 (idea-4792): checkout requires .git dir or file; empty mount-point, symlink .git, and post-read removal fail closed", async () => {
  const root = mkdtempSync(join(home, "find-l3-"));
  const repoDir = join(root, "repo-dir");
  const worktreeDir = join(root, "worktree-file");
  const emptyMountDir = join(root, "empty-mount");
  const symlinkGitDir = join(root, "symlink-git");
  const realGitTarget = join(root, "real-git-target");
  mkdirSync(join(repoDir, ".git"), { recursive: true });
  mkdirSync(worktreeDir);
  writeFileSync(join(worktreeDir, ".git"), "gitdir: /somewhere/else/.git/worktrees/wt\n");
  mkdirSync(emptyMountDir);
  mkdirSync(realGitTarget);
  mkdirSync(symlinkGitDir);
  symlinkSync(realGitTarget, join(symlinkGitDir, ".git"));

  upsertProposal("alpha", "wt", { id: "prop-wt-1", title: "WT", status: "open", promise }, owner, root, worktreeDir);

  // .git dir and .git file (linked worktree) are treated as present checkouts by findProposals.
  const present = findProposals("alpha", [
    { laneId: "empty-lane", baseDir: repoDir },
    { laneId: "wt", baseDir: worktreeDir },
  ], null, root, { skipMissingBase: true });
  assert.deepEqual(present.items.map((i) => [i.laneId, i.proposal.id]), [["wt", "prop-wt-1"]]);
  assert.equal("skippedLanes" in present, false);

  // Empty mount-point folder (no .git) and symlink .git are treated as missingBase by findProposals (never complete).
  for (const [lane, dir] of [["mount", emptyMountDir], ["sym", symlinkGitDir]]) {
    const partialOne = findProposals("alpha", [
      { laneId: "wt", baseDir: worktreeDir },
      { laneId: lane, baseDir: dir },
    ], null, root, { skipMissingBase: true });
    assert.deepEqual(partialOne.items.map((i) => [i.laneId, i.proposal.id]), [["wt", "prop-wt-1"]]);
    assert.deepEqual(partialOne.skippedLanes, [lane]);
    assertNoHostPaths(partialOne, root);
    assert.throws(
      () => findProposals("alpha", [
        { laneId: "wt", baseDir: worktreeDir },
        { laneId: lane, baseDir: dir },
      ], null, root),
      (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE" && !err.message.includes(root),
    );
  }

  // findProposals skips empty mount-point folder for pending=1, keeps explicit-id 409, leaks no paths.
  const partial = findProposals("alpha", [
    { laneId: "wt", baseDir: worktreeDir },
    { laneId: "mount", baseDir: emptyMountDir },
  ], null, root, { skipMissingBase: true });
  assert.deepEqual(partial.items.map((i) => [i.laneId, i.proposal.id]), [["wt", "prop-wt-1"]]);
  assert.deepEqual(partial.skippedLanes, ["mount"]);
  assertNoHostPaths(partial, root);

  assert.throws(
    () => findProposals("alpha", [
      { laneId: "wt", baseDir: worktreeDir },
      { laneId: "mount", baseDir: emptyMountDir },
    ], "prop-wt-1", root, { skipMissingBase: true }),
    (err) => err.statusCode === 409 && err.code === "PROPOSALS_UNREADABLE" && !err.message.includes(root),
  );

  // Removing .git after read (simulated TOCTOU window) marks missingBase rather than returning stale doc.
  const fsMod = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const origReadFileSync = fsMod.default.readFileSync;
  let removedOnce = false;
  fsMod.default.readFileSync = (path, ...args) => {
    const out = origReadFileSync(path, ...args);
    if (!removedOnce && String(path).endsWith(join("wt", "PROPOSALS.json"))) {
      removedOnce = true;
      rmSync(join(worktreeDir, ".git"), { force: true });
    }
    return out;
  };
  syncBuiltinESMExports();
  try {
    const raced = findProposals("alpha", [
      { laneId: "empty-lane", baseDir: repoDir },
      { laneId: "wt", baseDir: worktreeDir },
    ], null, root, { skipMissingBase: true });
    assert.deepEqual(raced.items, []);
    assert.deepEqual(raced.skippedLanes, ["wt"]);
    assert.equal(removedOnce, true);
  } finally {
    fsMod.default.readFileSync = origReadFileSync;
    syncBuiltinESMExports();
  }
});
