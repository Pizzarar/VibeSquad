import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getLocalToken } from "../server/auth.mjs";
import {
  flipBackCommitment,
  isOurPreview,
  listPreviews,
  proposeCommitmentForMaster,
  startPreview,
  stopPreview,
  useCommitmentForMe,
} from "../server/branch-preview.mjs";
import {
  COMMITMENT_ERROR_CODES,
  CommitmentError,
  commitmentLedgerPath,
  openCommitmentLedger,
  syncResolvedHitToCommitments,
} from "../server/commitments.mjs";
import { getJudgingSession, getVersion, pinJudgingSession, registerVersion } from "../server/playable-versions.mjs";
import {
  addHit,
  listHits,
  onHitResolved,
  resolveHit,
  verifyHit,
  verifyHitsForPreview,
  verifyOpenHits,
} from "../server/preview-hits.mjs";
import { readLaneProposals } from "../server/proposals.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";

const tmpBase = process.env.VS_TEST_TMPDIR || join(process.env.HOME, ".cache", "vs-test-tmp", "k5");
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }).trim();
const commit = (repo, file, body, msg) => {
  writeFileSync(join(repo, file), body);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", msg);
  return git(repo, "rev-parse", "HEAD");
};

function makeRepoFixture(t) {
  mkdirSync(tmpBase, { recursive: true });
  const base = mkdtempSync(join(tmpBase, "k5-"));
  const repo = join(base, "repo");
  const scratch = join(base, "scratch");
  const home = join(base, "home");
  for (const d of [repo, scratch, home]) mkdirSync(d, { recursive: true });
  git(repo, "init", "-q", "-b", "master");
  writeFileSync(join(repo, "check.mjs"), "import {existsSync} from 'node:fs'; process.exit(existsSync('fixed.txt') ? 0 : 1);\n");
  const masterSha = commit(repo, "a.txt", "1", "init");
  git(repo, "checkout", "-q", "-b", "feat/k5-try");
  const branchSha = commit(repo, "b.txt", "2", "branch start");

  t.after(async () => {
    for (const proj of ["vibesquad", "demo"]) {
      for (const p of listPreviews(proj, { home })) {
        try { await stopPreview({ project: proj, ref: p.ref, repoRoot: repo, root: scratch, home }); } catch {
          if (isOurPreview(p)) { try { process.kill(p.pid, "SIGTERM"); } catch {} }
        }
      }
    }
    rmSync(base, { recursive: true, force: true });
  });

  const fakeBuild = async (cwd) => {
    mkdirSync(join(cwd, "dist"), { recursive: true });
    writeFileSync(join(cwd, "dist", "index.html"), "<h1>k5-preview</h1>");
  };

  return { base, repo, scratch, home, masterSha, branchSha, fakeBuild };
}

test("hits accept, validate, persist, and emit commitmentId (top-level and meta)", async (t) => {
  const f = makeRepoFixture(t);

  // Invalid top-level commitmentId is rejected
  await assert.rejects(
    () => addHit({ project: "vibesquad", ref: "feat/k5-try", sha: f.branchSha, text: "bad cmt", commitmentId: "../bad", home: f.home }),
    (err) => err.code === "BAD_COMMITMENT_ID",
  );
  await assert.rejects(
    () => addHit({ project: "vibesquad", ref: "feat/k5-try", sha: f.branchSha, text: "empty cmt", commitmentId: "   ", home: f.home }),
    (err) => err.code === "BAD_COMMITMENT_ID",
  );

  // Invalid meta.commitmentId is loosely dropped without throwing
  const dropped = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "loose drop",
    meta: { origin: "tester-report", commitmentId: "bad\0id" },
    home: f.home,
  });
  assert.equal(dropped.commitmentId, undefined);
  assert.equal(dropped.meta?.commitmentId, undefined);

  // Valid top-level commitmentId persists and emits on resolved event
  const cmtId = "cmt_abc123_deadbe";
  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "repro hit with commitmentId",
    repro: ["node", "check.mjs"],
    commitmentId: cmtId,
    meta: { origin: "tester-report", reportId: "idea-3093" },
    home: f.home,
  });
  assert.equal(h.commitmentId, cmtId);
  assert.equal(listHits("vibesquad", { ref: "feat/k5-try", home: f.home }).find((x) => x.id === h.id)?.commitmentId, cmtId);

  const events = [];
  const unsub = onHitResolved((ev) => events.push(ev));
  t.after(unsub);

  const fixSha = commit(f.repo, "fixed.txt", "ok", "fix hit");
  const resolved = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    lane: "mod",
  });
  assert.equal(resolved.status, "resolved");
  assert.equal(events.length, 1);
  assert.equal(events[0].commitmentId, cmtId);
  assert.equal(events[0].resolvedSha, fixSha);
});

test("TS7b resolved event transitions linked commitment to ready_to_try and rejects stale revisions or missing SHA", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });

  // 1. Commitment linked via commitmentId on hit -> transitions building -> ready_to_try on resolveHit
  const { commitment: c1 } = await ledger.add({
    kind: "bug",
    title: "Fix Try button",
    sourceMsgId: "msg-k5-1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c1.id, "building", { previewRef: "feat/k5-try" });

  const hit1 = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "button broken",
    commitmentId: c1.id,
    home: f.home,
  });

  const fixSha1 = commit(f.repo, "fix1.txt", "1", "fix 1");
  await resolveHit({
    project: "vibesquad",
    id: hit1.id,
    resolvedSha: fixSha1,
    home: f.home,
    lane: "mod",
    buildRevision: 1,
    getCurrentStampCommit: () => fixSha1,
  });

  const after1 = ledger.get(c1.id);
  assert.equal(after1.state, "ready_to_try");
  assert.equal(after1.sha, fixSha1);
  assert.equal(after1.previewRef, "feat/k5-try");
  assert.equal(after1.buildRevision, 1);

  // 2. Stale revision: owner revises commitment mid-build (revision 1 -> 2, buildRevision stays 1)
  const { commitment: c2 } = await ledger.add({
    kind: "work",
    title: "Add shortcut",
    sourceMsgId: "msg-k5-2",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c2.id, "building", { previewRef: "feat/k5-try" });
  await ledger.revise(c2.id, { title: "Add shortcut + tooltip" });

  const hit2 = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "shortcut missing",
    commitmentId: c2.id,
    home: f.home,
  });
  const fixSha2 = commit(f.repo, "fix2.txt", "2", "fix 2");
  await resolveHit({
    project: "vibesquad",
    id: hit2.id,
    resolvedSha: fixSha2,
    home: f.home,
    lane: "mod",
    buildRevision: 1,
  });
  assert.equal(ledger.get(c2.id).state, "building");
  assert.equal(ledger.get(c2.id).revision, 2);

  // 3. Missing SHA or invalid SHA never marks ready_to_try
  const missingShaRes = await syncResolvedHitToCommitments(
    { id: "hit_fake", project: "vibesquad", ref: "feat/k5-try", resolvedSha: "", commitmentId: c2.id },
    { home: f.home, laneId: "mod", buildRevision: 2 },
  );
  assert.equal(missingShaRes.updated.length, 0);
  assert.equal(missingShaRes.skipped[0].reason, "missing_sha");
  assert.equal(ledger.get(c2.id).state, "building");

  // 4. H1: event.buildRevision = 2 cannot advance c2 when c2.buildRevision = 1
  const prematureSync = await syncResolvedHitToCommitments(
    { id: "hit_premature", project: "vibesquad", ref: "feat/k5-try", resolvedSha: fixSha2 },
    { home: f.home, laneId: "mod", buildRevision: 2 },
  );
  assert.equal(prematureSync.updated.length, 0);
  assert.equal(prematureSync.skipped[0].reason, "stale_build_revision");
  assert.equal(ledger.get(c2.id).state, "building");

  // Once a new build starts at revision 2 (hold -> release to building bumps buildRevision to 2), syncByRef succeeds
  await ledger.hold(c2.id);
  await ledger.release(c2.id, { state: "building" });
  assert.equal(ledger.get(c2.id).buildRevision, 2);

  // Linking by previewRef (no commitmentId on hit) transitions matching building commitment when buildRevision matches
  const syncByRef = await syncResolvedHitToCommitments(
    { id: "hit_ref", project: "vibesquad", ref: "feat/k5-try", resolvedSha: fixSha2 },
    { home: f.home, laneId: "mod", buildRevision: 2, currentStampCommit: fixSha2 },
  );
  assert.equal(syncByRef.updated.length, 1);
  assert.equal(syncByRef.updated[0].id, c2.id);
  assert.equal(ledger.get(c2.id).state, "ready_to_try");
});

test("Try actions: Use for me, Flip back, and Propose for master keep master gated", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });

  // Register a baseline version and pin it as owner's prior version
  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "master baseline" },
    { homeDir: f.home },
  );
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "Tryable feature",
    sourceMsgId: "msg-k5-try",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });

  // Not ready_to_try yet -> Use for me and Propose for master refuse
  await assert.rejects(
    () => useCommitmentForMe({
      teamId: "vibesquad", laneId: "mod", commitmentId: c.id,
      repoRoot: f.repo, root: f.scratch, home: f.home, build: f.fakeBuild,
    }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  assert.throws(
    () => proposeCommitmentForMaster({
      teamId: "vibesquad", laneId: "mod", commitmentId: c.id,
      rootDir: f.base, home: f.home,
    }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );

  // Mark ready_to_try via markReady
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
  });

  // Pin baseline first so Flip back restores it
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });

  // Use for me -> starts branch preview and pins it
  const used = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  assert.equal(used.ok, true);
  assert.equal(used.action, "use_for_me");
  assert.equal(used.previousPinnedVersionId, baseline.versionId);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, used.versionId);
  assert.equal(git(f.repo, "rev-parse", "master"), f.masterSha);

  // Flip back -> restores baseline pin and stops preview
  const flipped = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: used.previousPinnedVersionId,
    expectedVersionId: used.versionId,
    expectedTryOpId: used.tryOpId,
    expectedPreviewId: used.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(flipped.ok, true);
  assert.equal(flipped.action, "flip_back");
  assert.equal(flipped.stopped.stopped, true);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);

  // Propose for master -> creates open proposal, does NOT authorize or merge master or adopt commitment
  const proposed = proposeCommitmentForMaster({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    actor: { kind: "owner", id: "owner" },
    rootDir: f.base,
    home: f.home,
  });
  assert.equal(proposed.ok, true);
  assert.equal(proposed.gated, true);
  assert.equal(proposed.merged, false);
  assert.equal(proposed.proposal.status, "open");
  assert.equal(proposed.proposal.buildAuthorization, undefined);
  assert.ok(proposed.proposal.refs.includes(`commitment:${c.id}`));
  assert.equal(ledger.get(c.id).state, "ready_to_try");
  assert.equal(git(f.repo, "rev-parse", "master"), f.masterSha);
  const proposalsDoc = readLaneProposals("vibesquad", "mod", f.base);
  assert.equal(proposalsDoc.proposals.length, 1);
});

test("HTTP Try endpoints enforce owner-only Use for me / Flip back and no cross-lane or unauth bypass", async (t) => {
  const f = makeRepoFixture(t);
  const api = createVibesquadMiddleware(f.base, {
    homeDir: f.home,
    repoRoot: f.repo,
    scratchRoot: f.scratch,
    previewBuild: f.fakeBuild,
    getCurrentStampCommit: () => f.branchSha,
    backend: { listAgents: async () => [] },
    verifyAgent: async ({ id }) => {
      if (id === "rn-lead-mod") return { id, team: "vibesquad", lane: "mod", role: "lead" };
      if (id === "rn-worker-mod") return { id, team: "vibesquad", lane: "mod", role: "worker" };
      if (id === "rn-lead-otherlane") return { id, team: "vibesquad", lane: "desk", role: "lead" };
      if (id === "rn-lead-otherteam") return { id, team: "otherteam", lane: "mod", role: "lead" };
      return null;
    },
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const port = server.address().port;
  const tryUrl = `http://127.0.0.1:${port}/api/commitments/try`;
  const ownerHeaders = { "x-vibesquad-token": getLocalToken(), "content-type": "application/json" };
  const agentHeaders = (id) => ({
    "x-vs-agent-id": id,
    "x-vs-agent-token": "verified",
    "content-type": "application/json",
  });
  const postTry = (body, headers) => fetch(tryUrl, { method: "POST", headers, body: JSON.stringify(body) });

  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "HTTP Try flow",
    sourceMsgId: "msg-http-k5",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
  });

  // Unauthenticated caller rejected
  const unauthRes = await postTry(
    { action: "use_for_me", teamId: "vibesquad", laneId: "mod", id: c.id },
    { "content-type": "application/json" },
  );
  assert.equal(unauthRes.status, 403);

  // Agents cannot call Use for me or Flip back (owner-only)
  for (const act of ["use_for_me", "flip_back"]) {
    const agentTryRes = await postTry(
      { action: act, teamId: "vibesquad", laneId: "mod", id: c.id },
      agentHeaders("rn-lead-mod"),
    );
    assert.equal(agentTryRes.status, 403);
  }

  // Worker, cross-lane, and cross-team agents cannot call propose_for_master
  for (const badAgent of ["rn-worker-mod", "rn-lead-otherlane", "rn-lead-otherteam"]) {
    const res = await postTry(
      { action: "propose_for_master", teamId: "vibesquad", laneId: "mod", id: c.id },
      agentHeaders(badAgent),
    );
    assert.equal(res.status, 403);
  }

  // Owner Use for me -> Flip back -> Propose for master
  const useRes = await postTry(
    { action: "use_for_me", teamId: "vibesquad", laneId: "mod", id: c.id },
    ownerHeaders,
  );
  assert.equal(useRes.status, 200);
  const useJson = await useRes.json();
  assert.equal(useJson.ok, true);
  assert.equal(useJson.action, "use_for_me");

  const flipRes = await postTry(
    {
      action: "flip_back",
      teamId: "vibesquad",
      laneId: "mod",
      id: c.id,
      previousVersionId: useJson.previousPinnedVersionId,
      versionId: useJson.versionId,
      tryOpId: useJson.tryOpId,
      previewId: useJson.previewId,
    },
    ownerHeaders,
  );
  assert.equal(flipRes.status, 200);
  const flipJson = await flipRes.json();
  assert.equal(flipJson.ok, true);
  assert.equal(flipJson.stopped.stopped, true);

  // Verified lane lead CAN propose for master on their own lane (still gated)
  const propRes = await postTry(
    { action: "propose_for_master", teamId: "vibesquad", laneId: "mod", id: c.id },
    agentHeaders("rn-lead-mod"),
  );
  assert.equal(propRes.status, 200);
  const propJson = await propRes.json();
  assert.equal(propJson.ok, true);
  assert.equal(propJson.gated, true);
  assert.equal(propJson.merged, false);
  assert.equal(propJson.proposal.status, "open");
  assert.equal(propJson.proposal.buildAuthorization, undefined);
});

test("H1 regression: syncResolvedHitToCommitments requires positive integer buildRevision matching commitment.buildRevision", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });

  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "H1 buildRevision guard",
    sourceMsgId: "msg-h1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });

  // Missing / zero / negative buildRevision must fail closed (never fall back to current.buildRevision)
  for (const badRev of [undefined, 0, -1, 1.5]) {
    const res = await syncResolvedHitToCommitments(
      { id: "hit_h1_bad", project: "vibesquad", ref: "feat/k5-try", resolvedSha: f.branchSha, commitmentId: c.id },
      { home: f.home, laneId: "mod", buildRevision: badRev },
    );
    assert.equal(res.updated.length, 0);
    assert.equal(res.skipped[0].reason, "missing_build_revision");
    assert.equal(ledger.get(c.id).state, "building");
  }

  // Revise bumps revision to 2 while buildRevision remains 1; event.buildRevision=2 must be rejected
  await ledger.revise(c.id, { title: "H1 buildRevision guard v2" });
  const higherRev = await syncResolvedHitToCommitments(
    { id: "hit_h1_hi", project: "vibesquad", ref: "feat/k5-try", resolvedSha: f.branchSha, commitmentId: c.id },
    { home: f.home, laneId: "mod", buildRevision: 2 },
  );
  assert.equal(higherRev.updated.length, 0);
  assert.equal(higherRev.skipped[0].reason, "stale_build_revision");
  assert.equal(ledger.get(c.id).state, "building");
});

test("H2 regression: useCommitmentForMe rejects moved branch tip, stale prior preview, and mismatched versionId", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });

  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  const wrongVersion = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "worktree", branch: "feat/k5-try", label: "wrong sha version" },
    { homeDir: f.home },
  );
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });

  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "H2 sha binding",
    sourceMsgId: "msg-h2",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
  });

  // 1. Caller-supplied versionId pointing to a different commit SHA is rejected
  await assert.rejects(
    () => useCommitmentForMe({
      teamId: "vibesquad",
      laneId: "mod",
      commitmentId: c.id,
      repoRoot: f.repo,
      root: f.scratch,
      home: f.home,
      build: f.fakeBuild,
      versionId: wrongVersion.versionId,
    }),
    (err) => err.code === "SHA_MISMATCH",
  );
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);

  // 2. Stale prior preview pinned to an older SHA is rejected
  const { startPreview } = await import("../server/branch-preview.mjs");
  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  // Advance branch tip and mark a second commitment ready at the new SHA while prior preview stays at f.branchSha
  const movedSha = commit(f.repo, "moved.txt", "moved", "move branch tip");
  const { commitment: c2 } = await ledger.add({
    kind: "work",
    title: "H2 stale prior preview",
    sourceMsgId: "msg-h2-2",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c2.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c2.id, {
    buildRevision: 1,
    currentStampCommit: movedSha,
    sha: movedSha,
    previewRef: "feat/k5-try",
  });
  await assert.rejects(
    () => useCommitmentForMe({
      teamId: "vibesquad",
      laneId: "mod",
      commitmentId: c2.id,
      repoRoot: f.repo,
      root: f.scratch,
      home: f.home,
      build: f.fakeBuild,
    }),
    (err) => err.code === "SHA_MISMATCH",
  );

  // 3. Moved branch tip (no prior preview, tip !== commitment.sha) is rejected for c (pinned to f.branchSha)
  await stopPreview({ project: "vibesquad", ref: "feat/k5-try", repoRoot: f.repo, root: f.scratch, home: f.home });
  const { unlinkSync } = await import("node:fs");
  const { previewSlug } = await import("../server/branch-preview.mjs");
  unlinkSync(join(f.home, "branch-previews", "vibesquad", `${previewSlug("feat/k5-try")}.pin.json`));
  await assert.rejects(
    () => useCommitmentForMe({
      teamId: "vibesquad",
      laneId: "mod",
      commitmentId: c.id,
      repoRoot: f.repo,
      root: f.scratch,
      home: f.home,
      build: f.fakeBuild,
    }),
    (err) => err.code === "SHA_MISMATCH",
  );
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);
});

test("M1 regression: vs version preview --verify passes lane context so hits do not fail with missing_scope", async (t) => {
  const f = makeRepoFixture(t);
  const { parseArgs } = await import("../cli/vs.mjs");
  const flags = parseArgs(["version", "preview", "feat/k5-try", "--verify", "--lane", "mod", "--build-revision", "1", "--json"]);
  assert.equal(flags.verify, true);
  assert.equal(flags.lane, "mod");
  assert.equal(flags.buildRevision, "1");

  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "M1 CLI lane resolution",
    sourceMsgId: "msg-m1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });

  // Hit created with lane (as CLI addHit now passes) resolves lane even when verifyHit omits lane
  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "cli hit with lane",
    repro: ["node", "check.mjs"],
    commitmentId: c.id,
    lane: "mod",
    home: f.home,
  });
  assert.equal(h.lane, "mod");

  const fixM1Sha = commit(f.repo, "fixed.txt", "ok", "fix m1 hit");
  const verified = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    getCurrentStampCommit: () => fixM1Sha,
  });
  assert.equal(verified.status, "resolved");
  assert.equal(verified.commitmentSync?.status, "synced");
  assert.equal(ledger.get(c.id).state, "ready_to_try");
});

test("M2 regression: verifyHit and resolveHit retry commitment sync idempotently after transient sync failure", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });

  const { commitment: c1 } = await ledger.add({
    kind: "bug",
    title: "M2 resolveHit retry",
    sourceMsgId: "msg-m2-1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c1.id, "building", { previewRef: "feat/k5-try" });

  const h1 = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "transient sync failure on resolveHit",
    commitmentId: c1.id,
    home: f.home,
  });

  const events1 = [];
  const unsub = onHitResolved((ev) => events1.push(ev));
  t.after(unsub);

  const fixSha = commit(f.repo, "fixed.txt", "ok", "fix m2");
  const firstResolve = await resolveHit({
    project: "vibesquad",
    id: h1.id,
    resolvedSha: fixSha,
    home: f.home,
    lane: "mod",
    buildRevision: 1,
    syncCommitments: async () => { throw new Error("transient lock timeout"); },
  });
  assert.equal(firstResolve.status, "resolved");
  assert.equal(firstResolve.commitmentSync?.status, "failed");
  assert.equal(ledger.get(c1.id).state, "building");
  assert.equal(events1.length, 1);

  // Retry resolveHit -> syncs idempotently without re-emitting onHitResolved
  const retryResolve = await resolveHit({
    project: "vibesquad",
    id: h1.id,
    resolvedSha: fixSha,
    home: f.home,
    lane: "mod",
    buildRevision: 1,
    getCurrentStampCommit: () => fixSha,
  });
  assert.equal(retryResolve.status, "resolved");
  assert.equal(retryResolve.commitmentSync?.status, "synced");
  assert.equal(ledger.get(c1.id).state, "ready_to_try");
  assert.equal(events1.length, 1);

  // Same for verifyHit
  const { commitment: c2 } = await ledger.add({
    kind: "bug",
    title: "M2 verifyHit retry",
    sourceMsgId: "msg-m2-2",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c2.id, "building", { previewRef: "feat/k5-try" });

  const h2 = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "transient sync failure on verifyHit",
    repro: ["node", "check.mjs"],
    commitmentId: c2.id,
    home: f.home,
  });

  const firstVerify = await verifyHit({
    project: "vibesquad",
    id: h2.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    lane: "mod",
    buildRevision: 1,
    syncCommitments: async () => { throw new Error("transient io error"); },
  });
  assert.equal(firstVerify.status, "resolved");
  assert.equal(firstVerify.commitmentSync?.status, "failed");
  assert.equal(ledger.get(c2.id).state, "building");

  const retryVerify = await verifyHit({
    project: "vibesquad",
    id: h2.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    lane: "mod",
    buildRevision: 1,
    getCurrentStampCommit: () => fixSha,
  });
  assert.equal(retryVerify.status, "resolved");
  assert.equal(retryVerify.commitmentSync?.status, "synced");
  assert.equal(ledger.get(c2.id).state, "ready_to_try");
});

test("H1 regression (k5): HTTP markReady and set(ready_to_try) reject stale buildRevision after revise", async (t) => {
  const f = makeRepoFixture(t);
  writeFileSync(join(f.home, "build-stamp.json"), JSON.stringify({ commit: f.branchSha }));
  const api = createVibesquadMiddleware(f.base, {
    homeDir: f.home,
    repoRoot: f.repo,
    scratchRoot: f.scratch,
    verifyAgent: async ({ id }) => (id === "rn-lead-mod" ? { id, team: "vibesquad", lane: "mod", role: "lead" } : null),
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const url = `http://127.0.0.1:${server.address().port}/api/commitments`;
  const headers = { "x-vs-agent-id": "rn-lead-mod", "x-vs-agent-token": "verified", "content-type": "application/json" };
  const post = (body) => fetch(url, { method: "POST", headers, body: JSON.stringify(body) }).then((r) => r.json());

  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "H1 HTTP buildRevision check",
    sourceMsgId: "msg-h1-http",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { sha: f.branchSha, previewRef: "feat/k5-try" });
  // Revise bumps revision 1 -> 2 while buildRevision remains 1
  await ledger.revise(c.id, { title: "H1 HTTP buildRevision check v2" });
  assert.equal(ledger.get(c.id).revision, 2);
  assert.equal(ledger.get(c.id).buildRevision, 1);

  for (const body of [
    { action: "markReady", teamId: "vibesquad", laneId: "mod", id: c.id, buildRevision: 2 },
    { action: "set", teamId: "vibesquad", laneId: "mod", id: c.id, state: "ready_to_try", buildRevision: 2 },
    { action: "markReady", teamId: "vibesquad", laneId: "mod", id: c.id, buildRevision: 1 },
  ]) {
    const res = await post(body);
    assert.equal(res.ready, false);
    assert.ok(res.reason === "stale_build_revision" || res.reason === "stale_revision");
    assert.equal(ledger.get(c.id).state, "building");
  }
});

test("M1 regression (k5): persisted hit lane beats verifier lane, falling back to opts.lane only when absent", async (t) => {
  const f = makeRepoFixture(t);
  const modLedger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const deskLedger = openCommitmentLedger({ teamId: "vibesquad", laneId: "desk" }, { rootDir: f.home });

  const { commitment: cMod } = await modLedger.add({
    kind: "bug",
    title: "M1 persisted lane commitment",
    sourceMsgId: "msg-m1-k5-1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await modLedger.transition(cMod.id, "building", { previewRef: "feat/k5-try" });

  const { commitment: cDesk } = await deskLedger.add({
    kind: "bug",
    title: "M1 fallback lane commitment",
    sourceMsgId: "msg-m1-k5-2",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await deskLedger.transition(cDesk.id, "building", { previewRef: "feat/k5-try" });

  const hWithLane = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "hit with persisted lane",
    repro: ["node", "check.mjs"],
    commitmentId: cMod.id,
    lane: "mod",
    home: f.home,
  });
  const hLegacy = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "older hit without persisted lane",
    repro: ["node", "check.mjs"],
    commitmentId: cDesk.id,
    home: f.home,
  });

  const events = [];
  const unsub = onHitResolved((ev) => events.push(ev));
  t.after(unsub);

  const fixM1K5Sha = commit(f.repo, "fixed.txt", "ok", "fix m1 k5");

  // Verifier passes wrong lane "desk" for hWithLane -> persisted "mod" must win
  const resWithLane = await verifyHit({
    project: "vibesquad",
    id: hWithLane.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    lane: "desk",
    buildRevision: 1,
    getCurrentStampCommit: () => fixM1K5Sha,
  });
  assert.equal(resWithLane.status, "resolved");
  assert.equal(resWithLane.commitmentSync?.status, "synced");
  assert.equal(modLedger.get(cMod.id).state, "ready_to_try");
  assert.equal(events.find((e) => e.id === hWithLane.id)?.lane, "mod");

  // Verifier passes "desk" for hLegacy (no persisted lane) -> falls back to opts.lane "desk"
  const resLegacy = await verifyHit({
    project: "vibesquad",
    id: hLegacy.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    lane: "desk",
    buildRevision: 1,
    getCurrentStampCommit: () => fixM1K5Sha,
  });
  assert.equal(resLegacy.status, "resolved");
  assert.equal(resLegacy.commitmentSync?.status, "synced");
  assert.equal(deskLedger.get(cDesk.id).state, "ready_to_try");
  assert.equal(events.find((e) => e.id === hLegacy.id)?.lane, "desk");
});

test("M2 regression (k5): verifyHitsForPreview retries unresolved commitmentSync on already-resolved hits", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });

  const { commitment: c1 } = await ledger.add({
    kind: "bug",
    title: "M2 batch pending sync",
    sourceMsgId: "msg-m2-k5-1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c1.id, "building", { previewRef: "feat/k5-try" });

  const { commitment: c2 } = await ledger.add({
    kind: "bug",
    title: "M2 batch failed sync",
    sourceMsgId: "msg-m2-k5-2",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c2.id, "building", { previewRef: "feat/k5-try" });

  const hPending = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "resolved without buildRevision -> pending",
    commitmentId: c1.id,
    lane: "mod",
    home: f.home,
  });
  const hFailed = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "resolved with transient error -> failed",
    repro: ["node", "check.mjs"],
    commitmentId: c2.id,
    lane: "mod",
    home: f.home,
  });

  const fixSha = commit(f.repo, "fixed.txt", "ok", "fix m2 batch");
  const r1 = await resolveHit({
    project: "vibesquad",
    id: hPending.id,
    resolvedSha: fixSha,
    home: f.home,
    lane: "mod",
  });
  assert.equal(r1.status, "resolved");
  assert.equal(r1.commitmentSync?.status, "pending");

  const r2 = await resolveHit({
    project: "vibesquad",
    id: hFailed.id,
    resolvedSha: fixSha,
    home: f.home,
    lane: "mod",
    buildRevision: 1,
    syncCommitments: async () => { throw new Error("transient failure"); },
  });
  assert.equal(r2.status, "resolved");
  assert.equal(r2.commitmentSync?.status, "failed");

  const events = [];
  const unsub = onHitResolved((ev) => events.push(ev));
  t.after(unsub);

  // Batch verify (verifyHitsForPreview / verifyOpenHits) retries both resolved hits without re-emitting onHitResolved
  const batch = await verifyHitsForPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    getCurrentStampCommit: () => fixSha,
  });
  assert.equal(batch.length, 2);
  assert.ok(batch.every((h) => h.status === "resolved" && h.commitmentSync?.status === "synced"));
  assert.equal(ledger.get(c1.id).state, "ready_to_try");
  assert.equal(ledger.get(c2.id).state, "ready_to_try");
  assert.equal(events.length, 0);
  assert.equal(typeof verifyOpenHits, "function");
});

test("H1 regression (rn-d1d132a07311): retry reuses persisted buildRevision instead of accepting newer revision", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "H1 retry buildRevision",
    sourceMsgId: "msg-h1-rn",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });

  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "h1 retry race",
    commitmentId: c.id,
    lane: "mod",
    home: f.home,
  });

  const fixSha = commit(f.repo, "fixed.txt", "ok", "fix h1");
  const first = await resolveHit({
    project: "vibesquad",
    id: h.id,
    resolvedSha: fixSha,
    home: f.home,
    lane: "mod",
    buildRevision: 1,
    syncCommitments: async () => { throw new Error("transient sync error"); },
  });
  assert.equal(first.buildRevision, 1);
  assert.equal(first.commitmentSync?.status, "failed");

  // Owner revises commitment and starts a new build at buildRevision 2
  await ledger.revise(c.id, { title: "H1 retry buildRevision v2" });
  await ledger.hold(c.id);
  await ledger.release(c.id, { state: "building" });
  assert.equal(ledger.get(c.id).revision, 2);
  assert.equal(ledger.get(c.id).buildRevision, 2);

  // Retry with buildRevision: 2 must reuse persisted buildRevision 1 and NOT mark revision 2 ready
  const retried = await verifyOpenHits({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 2,
  });
  assert.equal(retried.length, 1);
  assert.equal(retried[0].buildRevision, 1);
  assert.ok(retried[0].commitmentSync?.skipped?.includes("stale_revision"));
  assert.equal(ledger.get(c.id).state, "building");
});

test("H2 regression (rn-d1d132a07311): useCommitmentForMe re-verifies readiness and revision after awaiting build", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");
  const { startPreview } = await import("../server/branch-preview.mjs");

  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });

  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "H2 mid-build revise",
    sourceMsgId: "msg-h2-rn",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
  });

  // 1. Revised to building during build -> refuses to pin old version
  await assert.rejects(
    () => useCommitmentForMe({
      teamId: "vibesquad",
      laneId: "mod",
      commitmentId: c.id,
      repoRoot: f.repo,
      root: f.scratch,
      home: f.home,
      startPreviewFn: async (opts) => {
        const preview = await startPreview({ ...opts, build: f.fakeBuild });
        await ledger.revise(c.id, { title: "H2 mid-build revise v2" });
        return preview;
      },
    }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);

  // 2. Rebuilt to a new ready_to_try revision during build -> refuses to pin old snapshot
  await ledger.hold(c.id);
  await ledger.release(c.id, { state: "building" });
  await ledger.markReady(c.id, {
    buildRevision: 2,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
  });
  await assert.rejects(
    () => useCommitmentForMe({
      teamId: "vibesquad",
      laneId: "mod",
      commitmentId: c.id,
      repoRoot: f.repo,
      root: f.scratch,
      home: f.home,
      startPreviewFn: async (opts) => {
        const preview = await startPreview({ ...opts, build: f.fakeBuild });
        await ledger.revise(c.id, { title: "H2 mid-build revise v3" });
        await ledger.hold(c.id);
        await ledger.release(c.id, { state: "building" });
        await ledger.markReady(c.id, {
          buildRevision: 3,
          currentStampCommit: f.branchSha,
          sha: f.branchSha,
          previewRef: "feat/k5-try",
        });
        return preview;
      },
    }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.REVISION_MISMATCH,
  );
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);
});

test("H3 regression (rn-d1d132a07311): reconcileCommitments does not demote branch-preview ready_to_try on live-runtime stamp_mismatch", async (t) => {
  const f = makeRepoFixture(t);
  const { reconcileCommitments } = await import("../server/commitments.mjs");
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });

  const { commitment: cBranch } = await ledger.add({
    kind: "work",
    title: "H3 branch preview",
    sourceMsgId: "msg-h3-branch",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(cBranch.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(cBranch.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const { commitment: cRuntime } = await ledger.add({
    kind: "work",
    title: "H3 runtime build",
    sourceMsgId: "msg-h3-runtime",
    sourceIndex: 0,
  });
  await ledger.transition(cRuntime.id, "building");
  await ledger.markReady(cRuntime.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
  });

  // Live runtime stamp is f.masterSha (!== f.branchSha): branch preview with matching preview stamp stays ready_to_try, runtime-only demotes
  const rec = await reconcileCommitments(
    { teamId: "vibesquad", laneId: "mod" },
    {
      rootDir: f.home,
      currentStampCommit: f.masterSha,
      getPreviewStampCommit: (record) => (record.previewRef === "feat/k5-try" ? f.branchSha : null),
    },
  );
  assert.equal(ledger.get(cBranch.id).state, "ready_to_try");
  assert.equal(ledger.get(cRuntime.id).state, "building");
  assert.deepEqual(rec.ready.map((c) => c.id), [cBranch.id]);
  assert.deepEqual(rec.demoted, [{ id: cRuntime.id, from: "ready_to_try", to: "building", reason: "stamp_mismatch" }]);
});

test("M1 regression (rn-d1d132a07311): explicit commitmentId validates bound previewRef under ledger lock", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: cOther } = await ledger.add({
    kind: "bug",
    title: "M1 bound ref",
    sourceMsgId: "msg-m1-rn",
    sourceIndex: 0,
    previewRef: "feat/other",
  });
  await ledger.transition(cOther.id, "building", { previewRef: "feat/other" });

  const res = await syncResolvedHitToCommitments(
    { id: "hit_m1_wrong_ref", project: "vibesquad", ref: "feat/k5-try", resolvedSha: f.branchSha, commitmentId: cOther.id },
    { home: f.home, laneId: "mod", buildRevision: 1 },
  );
  assert.equal(res.updated.length, 0);
  assert.equal(res.skipped[0].reason, "preview_ref_mismatch");
  assert.equal(ledger.get(cOther.id).state, "building");
  assert.equal(ledger.get(cOther.id).previewRef, "feat/other");
});

test("M2 regression (rn-d1d132a07311): pending commitmentSync marker is persisted atomically with hit resolution", async (t) => {
  const f = makeRepoFixture(t);
  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "m2 atomic pending marker",
    repro: ["node", "check.mjs"],
    lane: "mod",
    home: f.home,
  });

  commit(f.repo, "fixed.txt", "ok", "fix m2 atomic");
  let diskSyncDuringFinalize = null;
  await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    syncCommitments: async () => {
      const onDisk = listHits("vibesquad", { ref: "feat/k5-try", home: f.home }).find((x) => x.id === h.id);
      diskSyncDuringFinalize = onDisk?.commitmentSync;
      return { updated: [], skipped: [] };
    },
  });
  assert.equal(diskSyncDuringFinalize?.status, "pending");
});

test("M3 regression (rn-d1d132a07311): delayed flipBackCommitment does not overwrite a newer judging selection", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");

  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  const newer = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "feat/newer", label: "newer selection" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });

  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "M3 delayed flip back",
    sourceMsgId: "msg-m3-rn",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
  });

  const used = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, used.versionId);

  // Owner switches to a newer judging selection before delayed flip-back arrives
  await pinJudgingSession("vibesquad", newer.versionId, { homeDir: f.home });

  const flipped = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: used.previousPinnedVersionId,
    expectedVersionId: used.versionId,
    expectedTryOpId: used.tryOpId,
    expectedPreviewId: used.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(flipped.ok, true);
  assert.equal(flipped.pinRestored, false);
  assert.equal(flipped.restoredVersionId, null);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, newer.versionId);
});

test("H1 regression (rn-90e04d0ebef7): unbound hit resolution is not replayed against a newer buildRevision and requires fresh verification", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "H1 unbound resolution",
    sourceMsgId: "msg-h1-90e0",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });

  const hNoRepro = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "unbound riff hit",
    commitmentId: c.id,
    lane: "mod",
    home: f.home,
  });
  const hRepro = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "unbound repro hit",
    repro: ["node", "check.mjs"],
    commitmentId: c.id,
    lane: "mod",
    home: f.home,
  });

  const fixSha1 = commit(f.repo, "fixed.txt", "ok", "fix rev 1");
  const rNoRepro = await resolveHit({
    project: "vibesquad",
    id: hNoRepro.id,
    resolvedSha: fixSha1,
    home: f.home,
    lane: "mod",
  });
  assert.equal(rNoRepro.buildRevision, undefined);
  assert.equal(rNoRepro.commitmentSync?.status, "pending");

  const rRepro = await verifyHit({
    project: "vibesquad",
    id: hRepro.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    lane: "mod",
  });
  assert.equal(rRepro.status, "resolved");
  assert.equal(rRepro.buildRevision, undefined);
  assert.equal(rRepro.commitmentSync?.status, "pending");

  // Owner revises commitment and starts revision 2; break repro on tip so fresh verification fails
  await ledger.revise(c.id, { title: "H1 unbound resolution v2" });
  await ledger.hold(c.id);
  await ledger.release(c.id, { state: "building" });
  assert.equal(ledger.get(c.id).revision, 2);
  assert.equal(ledger.get(c.id).buildRevision, 2);
  rmSync(join(f.repo, "fixed.txt"));
  git(f.repo, "add", "-A");
  git(f.repo, "commit", "-q", "-m", "break repro on rev 2");

  const retriedRev2 = await verifyOpenHits({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 2,
  });
  assert.equal(retriedRev2.length, 2);
  const retriedNoRepro = retriedRev2.find((x) => x.id === hNoRepro.id);
  assert.equal(retriedNoRepro?.commitmentSync?.status, "pending");
  assert.ok(retriedNoRepro?.commitmentSync?.skipped?.includes("unbound_build_revision"));
  assert.equal(ledger.get(c.id).state, "building");

  // Restoring the fix and re-running verifyOpenHits with buildRevision 2 freshly verifies hRepro and binds rev 2
  const fixSha2 = commit(f.repo, "fixed.txt", "ok-v2", "fix rev 2");
  const retriedFixed = await verifyOpenHits({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 2,
    getCurrentStampCommit: () => fixSha2,
  });
  const boundRepro = retriedFixed.find((x) => x.id === hRepro.id);
  assert.equal(boundRepro?.buildRevision, 2);
  assert.equal(boundRepro?.resolvedSha, fixSha2);
  assert.equal(boundRepro?.commitmentSync?.status, "synced");
  assert.equal(ledger.get(c.id).state, "ready_to_try");
});

test("H2 regression (rn-90e04d0ebef7): useCommitmentForMe serializes readiness check with pin write under store lock", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");
  const { withFileLock } = await import("../server/file-lock.mjs");
  const { storePath } = await import("../server/playable-store.mjs");

  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  const branchVer = await registerVersion(
    { project: "vibesquad", commit: f.branchSha, kind: "ref", branch: "feat/k5-try", label: "branch" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });

  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "H2 lock wait race",
    sourceMsgId: "msg-h2-90e0",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const versionsFile = storePath("vibesquad", "versions", { homeDir: f.home });
  let pendingUse;
  await withFileLock(versionsFile, async () => {
    pendingUse = useCommitmentForMe({
      teamId: "vibesquad",
      laneId: "mod",
      commitmentId: c.id,
      versionId: branchVer.versionId,
      home: f.home,
    });
    await new Promise((r) => setTimeout(r, 30));
    await ledger.revise(c.id, { title: "H2 lock wait race v2" });
  });

  await assert.rejects(
    () => pendingUse,
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);
});

test("H3 regression (rn-90e04d0ebef7): reconcileCommitments validates against persisted buildSource and requires preview build for preview-sourced readiness", async (t) => {
  const f = makeRepoFixture(t);
  const { reconcileCommitments } = await import("../server/commitments.mjs");
  const { startPreview } = await import("../server/branch-preview.mjs");
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });

  // 1. Runtime-verified commitment that happens to have previewRef set (no preview build): must demote on runtime stamp change
  const { commitment: cRuntimeWithRef } = await ledger.add({
    kind: "work",
    title: "H3 runtime with previewRef",
    sourceMsgId: "msg-h3-90e0-1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(cRuntimeWithRef.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(cRuntimeWithRef.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
  });
  assert.equal(ledger.get(cRuntimeWithRef.id).buildSource, "runtime");

  // 2. Preview-verified commitment with NO preview build on disk: must demote with missing_stamp
  const { commitment: cPreviewNoBuild } = await ledger.add({
    kind: "work",
    title: "H3 preview without build",
    sourceMsgId: "msg-h3-90e0-2",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(cPreviewNoBuild.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(cPreviewNoBuild.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });
  assert.equal(ledger.get(cPreviewNoBuild.id).buildSource, "preview");

  // 3. Preview-verified commitment WITH a matching preview build on disk: stays ready_to_try even when runtime stamp differs
  git(f.repo, "checkout", "-q", "-b", "feat/k5-other", f.branchSha);
  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-other",
    repoRoot: f.repo,
    expectedSha: f.branchSha,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  const { commitment: cPreviewWithBuild } = await ledger.add({
    kind: "work",
    title: "H3 preview with build",
    sourceMsgId: "msg-h3-90e0-3",
    sourceIndex: 0,
    previewRef: "feat/k5-other",
  });
  await ledger.transition(cPreviewWithBuild.id, "building", { previewRef: "feat/k5-other" });
  await syncResolvedHitToCommitments(
    { id: "hit_h3_real_preview", project: "vibesquad", ref: "feat/k5-other", resolvedSha: f.branchSha, commitmentId: cPreviewWithBuild.id },
    { home: f.home, laneId: "mod", buildRevision: 1 },
  );
  assert.equal(ledger.get(cPreviewWithBuild.id).buildSource, "preview");

  const rec = await reconcileCommitments(
    { teamId: "vibesquad", laneId: "mod" },
    { rootDir: f.home, currentStampCommit: f.masterSha },
  );
  assert.equal(ledger.get(cRuntimeWithRef.id).state, "building");
  assert.equal(ledger.get(cPreviewNoBuild.id).state, "building");
  assert.equal(ledger.get(cPreviewWithBuild.id).state, "ready_to_try");
  assert.deepEqual(rec.ready.map((c) => c.id), [cPreviewWithBuild.id]);
  assert.deepEqual(rec.demoted, [
    { id: cRuntimeWithRef.id, from: "ready_to_try", to: "building", reason: "stamp_mismatch" },
    { id: cPreviewNoBuild.id, from: "ready_to_try", to: "building", reason: "missing_stamp" },
  ]);
});

test("M1 regression (rn-90e04d0ebef7): flipBackCommitment compares and restores pin atomically under store lock", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");
  const { withFileLock } = await import("../server/file-lock.mjs");
  const { storePath } = await import("../server/playable-store.mjs");

  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  const newer = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "feat/newer", label: "newer" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });

  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "M1 queued flip back",
    sourceMsgId: "msg-m1-90e0",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const used = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });

  const versionsFile = storePath("vibesquad", "versions", { homeDir: f.home });
  let pFlip;
  await withFileLock(versionsFile, async () => {
    pFlip = flipBackCommitment({
      teamId: "vibesquad",
      laneId: "mod",
      commitmentId: c.id,
      previousVersionId: used.previousPinnedVersionId,
      expectedVersionId: used.versionId,
      expectedTryOpId: used.tryOpId,
      expectedPreviewId: used.previewId,
      repoRoot: f.repo,
      root: f.scratch,
      home: f.home,
    });
    await new Promise((r) => setTimeout(r, 30));
    // Simulate a newer selection committing while flipBackCommitment is waiting on the store lock
    const doc = JSON.parse(readFileSync(versionsFile, "utf8"));
    doc.session.pinnedVersionId = newer.versionId;
    writeFileSync(versionsFile, JSON.stringify(doc, null, 2) + "\n");
  });

  const flipped = await pFlip;
  assert.equal(flipped.ok, true);
  assert.equal(flipped.pinRestored, false);
  assert.equal(flipped.restoredVersionId, null);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, newer.versionId);
});

test("M2 regression (rn-90e04d0ebef7): useCommitmentForMe captures the actually replaced pin inside the lock", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");

  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  const duringBuild = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "feat/during", label: "during-build" },
    { homeDir: f.home },
  );
  const branchVer = await registerVersion(
    { project: "vibesquad", commit: f.branchSha, kind: "ref", branch: "feat/k5-try", label: "branch" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });

  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "M2 undo target during build",
    sourceMsgId: "msg-m2-90e0",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const used = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    home: f.home,
    startPreviewFn: async () => {
      await pinJudgingSession("vibesquad", duringBuild.versionId, { homeDir: f.home });
      return { versionId: branchVer.versionId, pinnedSha: f.branchSha };
    },
  });

  assert.equal(used.versionId, branchVer.versionId);
  assert.equal(used.previousPinnedVersionId, duringBuild.versionId);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, branchVer.versionId);
});

test("H1 regression (rn-3fc389ab307b): verifyHit binds buildRevision before repro starts so mid-run revise is not marked ready", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "H1 bind buildRevision pre-run",
    sourceMsgId: "msg-h1-3fc3",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });

  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "repro for rev 1",
    repro: ["node", "check.mjs"],
    commitmentId: c.id,
    lane: "mod",
    home: f.home,
  });

  const fixSha = commit(f.repo, "fixed.txt", "ok", "fix h1 3fc3");
  let runCount = 0;
  const first = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    run: async () => {
      runCount += 1;
      await ledger.revise(c.id, { title: "H1 revised mid-run" });
      await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
      return { code: 0, timedOut: false };
    },
  });
  assert.equal(runCount, 1);
  assert.equal(first.resolvedBuildRevision, 1);
  assert.equal(ledger.get(c.id).revision, 2);
  assert.equal(ledger.get(c.id).buildRevision, 2);
  assert.equal(ledger.get(c.id).state, "building");

  // Retrying verifyOpenHits at buildRevision 2 must NOT reuse the rev 1 run; it must run fresh verification.
  await verifyOpenHits({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 2,
    getCurrentStampCommit: () => fixSha,
    run: async () => {
      runCount += 1;
      return { code: 1, timedOut: false };
    },
  });
  assert.equal(runCount, 2);
  assert.equal(ledger.get(c.id).state, "building");
});

test("H2 regression (rn-3fc389ab307b): useCommitmentForMe serializes readiness check and pin write with ledger lock", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");
  const { commitmentLedgerPath } = await import("../server/commitments.mjs");
  const { withFileLock } = await import("../server/file-lock.mjs");

  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  const branchVer = await registerVersion(
    { project: "vibesquad", commit: f.branchSha, kind: "ref", branch: "feat/k5-try", label: "branch" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });

  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "H2 ledger lock race",
    sourceMsgId: "msg-h2-3fc3",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const ledgerFile = commitmentLedgerPath({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  let pendingUse;
  await withFileLock(ledgerFile, async () => {
    pendingUse = useCommitmentForMe({
      teamId: "vibesquad",
      laneId: "mod",
      commitmentId: c.id,
      versionId: branchVer.versionId,
      home: f.home,
    });
    await new Promise((r) => setTimeout(r, 30));
    // Simulate a separate process revising the commitment ledger while holding the ledger lock
    const doc = JSON.parse(readFileSync(ledgerFile, "utf8"));
    doc.commitments[0].revision = 2;
    doc.commitments[0].state = "noted";
    delete doc.commitments[0].sha;
    writeFileSync(ledgerFile, JSON.stringify(doc, null, 2) + "\n");
  });

  await assert.rejects(
    () => pendingUse,
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);
});

test("H3 regression (rn-3fc389ab307b): hit sync checks preview stamp instead of resolvedSha and keeps mismatch retryable", async (t) => {
  const f = makeRepoFixture(t);
  const { startPreview } = await import("../server/branch-preview.mjs");
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });

  // Older preview pinned at f.branchSha
  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    expectedSha: f.branchSha,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });

  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "H3 older preview pinned",
    sourceMsgId: "msg-h3-3fc3",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });

  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "fixed on tip but preview is older",
    repro: ["node", "check.mjs"],
    commitmentId: c.id,
    lane: "mod",
    home: f.home,
  });

  const fixSha = commit(f.repo, "fixed.txt", "ok", "fix h3 3fc3");
  const initial = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
  });
  assert.equal(initial.status, "resolved");
  assert.equal(initial.resolvedSha, fixSha);
  assert.equal(initial.commitmentSync?.status, "pending");
  assert.ok(initial.commitmentSync?.skipped?.includes("stamp_mismatch"));
  assert.equal(ledger.get(c.id).state, "building");

  // Refresh preview to fixSha, then --verify (verifyOpenHits) retries the pending hit and marks ready_to_try
  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    refresh: true,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });

  const retried = await verifyOpenHits({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
  });
  assert.equal(retried.length, 1);
  assert.equal(retried[0].commitmentSync?.status, "synced");
  assert.equal(ledger.get(c.id).state, "ready_to_try");
});

test("M1 regression (rn-3fc389ab307b): flipBackCommitment does not stop a replacement preview on the same branch", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");
  const { isOurPreview, readPreview, startPreview, stopPreview } = await import("../server/branch-preview.mjs");
  const { withFileLock } = await import("../server/file-lock.mjs");
  const { storePath } = await import("../server/playable-store.mjs");

  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });

  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "M1 replacement preview",
    sourceMsgId: "msg-m1-3fc3",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const used = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });

  const versionsFile = storePath("vibesquad", "versions", { homeDir: f.home });
  let pFlip;
  let replacement;
  await withFileLock(versionsFile, async () => {
    pFlip = flipBackCommitment({
      teamId: "vibesquad",
      laneId: "mod",
      commitmentId: c.id,
      previousVersionId: used.previousPinnedVersionId,
      expectedVersionId: used.versionId,
      expectedTryOpId: used.tryOpId,
      expectedPreviewId: used.previewId,
      repoRoot: f.repo,
      root: f.scratch,
      home: f.home,
    });
    await new Promise((r) => setTimeout(r, 30));
    // Start a replacement preview on the same branch while flipBackCommitment is waiting on the store lock
    await stopPreview({ project: "vibesquad", ref: "feat/k5-try", repoRoot: f.repo, root: f.scratch, home: f.home });
    replacement = await startPreview({
      project: "vibesquad",
      ref: "feat/k5-try",
      repoRoot: f.repo,
      expectedSha: f.branchSha,
      root: f.scratch,
      home: f.home,
      build: f.fakeBuild,
    });
  });

  const flipped = await pFlip;
  assert.equal(flipped.ok, true);
  assert.equal(flipped.stopped.stopped, false);
  assert.equal(flipped.stopped.reason, "preview_changed");

  const current = readPreview("vibesquad", "feat/k5-try", { home: f.home });
  assert.equal(current?.previewId, replacement.previewId);
  assert.equal(isOurPreview(current), true);
  await stopPreview({ project: "vibesquad", ref: "feat/k5-try", repoRoot: f.repo, root: f.scratch, home: f.home });
});

test("M2 regression (rn-3fc389ab307b): retrying useCommitmentForMe preserves original undo target across retries", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");

  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });

  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "M2 retry undo target",
    sourceMsgId: "msg-m2-3fc3",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const first = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  assert.equal(first.previousPinnedVersionId, baseline.versionId);

  const retry = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  assert.equal(retry.versionId, first.versionId);
  assert.equal(retry.previousPinnedVersionId, baseline.versionId);

  const flipped = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: retry.previousPinnedVersionId,
    expectedVersionId: retry.versionId,
    expectedTryOpId: retry.tryOpId,
    expectedPreviewId: retry.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(flipped.pinRestored, true);
  assert.equal(flipped.restoredVersionId, baseline.versionId);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);
});

test("H1 regression (rn-a1fd437bd896): verifyHit binds pre-repro ledger revision even when buildRevision is supplied", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "H1 supplied buildRevision race",
    sourceMsgId: "msg-h1-a1fd",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });

  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "repro started at rev 1 with buildRevision 2 requested",
    repro: ["node", "check.mjs"],
    commitmentId: c.id,
    lane: "mod",
    home: f.home,
  });

  const fixSha = commit(f.repo, "fixed.txt", "ok", "fix h1 a1fd");
  let runCount = 0;
  const first = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 2,
    getCurrentStampCommit: () => fixSha,
    run: async () => {
      runCount += 1;
      await ledger.revise(c.id, { title: "H1 revised mid-run to rev 2" });
      await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
      return { code: 0, timedOut: false };
    },
  });
  assert.equal(runCount, 1);
  assert.equal(first.status, "resolved");
  assert.equal(first.buildRevision, undefined);
  assert.equal(first.resolvedBuildRevision, 1);
  assert.equal(first.commitmentSync?.status, "pending");
  assert.ok(first.commitmentSync?.skipped?.includes("build_revision_mismatch"));
  assert.equal(ledger.get(c.id).revision, 2);
  assert.equal(ledger.get(c.id).state, "building");

  // Once rev 2 is in the ledger before repro starts, verifyOpenHits freshly verifies and marks rev 2 ready_to_try
  const retried = await verifyOpenHits({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 2,
    getCurrentStampCommit: () => fixSha,
  });
  assert.equal(retried.length, 1);
  assert.equal(retried[0].buildRevision, 2);
  assert.equal(retried[0].commitmentSync?.status, "synced");
  assert.equal(ledger.get(c.id).state, "ready_to_try");
});

test("H2 regression (rn-a1fd437bd896): hit sync reads preview stamp under ledger lock and reconciliation demotions are retryable", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { previewSlug, startPreview } = await import("../server/branch-preview.mjs");
  const { commitmentLedgerPath, reconcileCommitments } = await import("../server/commitments.mjs");
  const { withFileLock } = await import("../server/file-lock.mjs");

  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    expectedSha: f.branchSha,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });

  const { commitment: c1 } = await ledger.add({
    kind: "bug",
    title: "H2 stamp read under lock",
    sourceMsgId: "msg-h2a-a1fd",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c1.id, "building", { previewRef: "feat/k5-try" });

  const fixSha = commit(f.repo, "fixed.txt", "ok", "fix h2 a1fd");
  const ledgerFile = commitmentLedgerPath({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  let pendingSync;
  await withFileLock(ledgerFile, async () => {
    pendingSync = syncResolvedHitToCommitments(
      {
        project: "vibesquad",
        ref: "feat/k5-try",
        resolvedSha: f.branchSha,
        commitmentId: c1.id,
        lane: "mod",
        buildRevision: 1,
      },
      { home: f.home },
    );
    await new Promise((r) => setTimeout(r, 30));
    // Simulate an external process publishing the refreshed pin while this ledger lock is held.
    const pinFile = join(f.home, "branch-previews", "vibesquad", `${previewSlug("feat/k5-try")}.pin.json`);
    const pin = JSON.parse(readFileSync(pinFile, "utf8"));
    writeFileSync(pinFile, JSON.stringify({ ...pin, pinnedSha: fixSha }, null, 2));
  });

  const syncRes = await pendingSync;
  assert.equal(syncRes.updated.length, 0);
  assert.equal(syncRes.skipped[0]?.reason, "stamp_mismatch");
  assert.equal(ledger.get(c1.id).state, "building");

  // Part B: a synced hit whose commitment was demoted by reconcileCommitments is retried by verifyOpenHits
  const { commitment: c2 } = await ledger.add({
    kind: "bug",
    title: "H2 demotion retry",
    sourceMsgId: "msg-h2b-a1fd",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c2.id, "building", { previewRef: "feat/k5-try" });
  const h2 = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "repro fixed on preview",
    repro: ["node", "check.mjs"],
    commitmentId: c2.id,
    lane: "mod",
    home: f.home,
  });
  const verified = await verifyHit({
    project: "vibesquad",
    id: h2.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
  });
  assert.equal(verified.commitmentSync?.status, "synced");
  assert.equal(ledger.get(c2.id).state, "ready_to_try");

  const rec = await reconcileCommitments(
    { teamId: "vibesquad", laneId: "mod" },
    { rootDir: f.home, receipt: null, getPreviewStampCommit: () => null },
  );
  assert.ok(rec.demoted.some((d) => d.id === c2.id));
  assert.equal(ledger.get(c2.id).state, "building");

  const retried = await verifyOpenHits({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
  });
  assert.equal(retried.length, 1);
  assert.equal(retried[0].id, h2.id);
  assert.equal(retried[0].commitmentSync?.status, "synced");
  assert.equal(ledger.get(c2.id).state, "ready_to_try");
});

test("M1 regression (rn-a1fd437bd896): delayed flipBackCommitment bound to tryOpId and previewId cannot undo newer Use for me", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");
  const { isOurPreview, readPreview } = await import("../server/branch-preview.mjs");

  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });

  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "M1 tryOpId and previewId guard",
    sourceMsgId: "msg-m1-a1fd",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const try1 = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  assert.ok(try1.tryOpId);
  assert.ok(try1.previewId);

  // Owner flips back, then runs Use for me again at the same SHA (reusing the same versionId)
  await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: try1.previousPinnedVersionId,
    expectedVersionId: try1.versionId,
    expectedTryOpId: try1.tryOpId,
    expectedPreviewId: try1.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });

  const try2 = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  assert.equal(try2.versionId, try1.versionId);
  assert.notEqual(try2.tryOpId, try1.tryOpId);
  assert.notEqual(try2.previewId, try1.previewId);

  // Delayed flipBack from try1 must NOT unpin try2 or stop try2's preview
  const staleFlip = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: try1.previousPinnedVersionId,
    expectedVersionId: try1.versionId,
    expectedTryOpId: try1.tryOpId,
    expectedPreviewId: try1.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(staleFlip.pinRestored, false);
  assert.equal(staleFlip.stopped.stopped, false);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, try2.versionId);
  const activePreview = readPreview("vibesquad", "feat/k5-try", { home: f.home });
  assert.equal(activePreview?.previewId, try2.previewId);
  assert.equal(isOurPreview(activePreview), true);

  // Current flipBack with try2's tokens succeeds
  const currentFlip = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: try2.previousPinnedVersionId,
    expectedVersionId: try2.versionId,
    expectedTryOpId: try2.tryOpId,
    expectedPreviewId: try2.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(currentFlip.pinRestored, true);
  assert.equal(currentFlip.stopped.stopped, true);
});

test("M2 regression (rn-a1fd437bd896): restarting a preview at the same SHA updates launch URL/port on reused playable version", async (t) => {
  const f = makeRepoFixture(t);
  const { startPreview, stopPreview } = await import("../server/branch-preview.mjs");
  const { getVersion } = await import("../server/playable-versions.mjs");

  const first = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    expectedSha: f.branchSha,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  const v1 = getVersion("vibesquad", first.versionId, { homeDir: f.home });
  assert.equal(v1?.launchScript, first.url);
  assert.equal(v1?.meta?.port, first.port);
  assert.equal(v1?.meta?.url, first.url);

  await stopPreview({ project: "vibesquad", ref: "feat/k5-try", repoRoot: f.repo, root: f.scratch, home: f.home });

  const restarted = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    expectedSha: f.branchSha,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  assert.equal(restarted.versionId, first.versionId);
  const v2 = getVersion("vibesquad", restarted.versionId, { homeDir: f.home });
  assert.equal(v2?.launchScript, restarted.url);
  assert.equal(v2?.meta?.port, restarted.port);
  assert.equal(v2?.meta?.url, restarted.url);
  assert.equal(v2?.runnablePath, restarted.scratch);
});

test("H1 regression (rn-1f5eca34fa6a): pre-repro candidate snapshot is persisted across retries and empty ledger snapshot blocks mid-repro additions", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const fixSha = commit(f.repo, "fixed.txt", "ok", "fix h1 1f5e");

  // Part A: Adding a second commitment during repro + forcing first sync pending -> retry only syncs the pre-repro candidate
  const { commitment: c1 } = await ledger.add({
    kind: "bug",
    title: "H1 pre-repro commitment",
    sourceMsgId: "msg-h1-1f5e-1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c1.id, "building", { previewRef: "feat/k5-try" });

  const h1 = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "hit with pre-repro c1",
    repro: ["node", "check.mjs"],
    lane: "mod",
    home: f.home,
  });

  let c2;
  let runCount = 0;
  const first = await verifyHit({
    project: "vibesquad",
    id: h1.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    getCurrentStampCommit: () => f.branchSha, // force stamp_mismatch -> pending
    run: async () => {
      runCount += 1;
      const added = await ledger.add({
        kind: "bug",
        title: "H1 mid-repro commitment",
        sourceMsgId: "msg-h1-1f5e-2",
        sourceIndex: 0,
        previewRef: "feat/k5-try",
      });
      c2 = added.commitment;
      await ledger.transition(c2.id, "building", { previewRef: "feat/k5-try" });
      return { code: 0, timedOut: false };
    },
  });
  assert.equal(runCount, 1);
  assert.equal(first.commitmentSync?.status, "pending");
  assert.deepEqual(first.resolvedBuildRevisions, { [c1.id]: 1 });
  assert.equal(ledger.get(c1.id).state, "building");
  assert.equal(ledger.get(c2.id).state, "building");

  // Retry with matching stamp (zero fresh repros): only c1 moves to ready_to_try; c2 stays building
  const retried = await verifyOpenHits({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    getCurrentStampCommit: () => fixSha,
    run: async () => {
      runCount += 1;
      return { code: 0, timedOut: false };
    },
  });
  assert.equal(runCount, 1);
  assert.equal(retried.length, 1);
  assert.equal(retried[0].commitmentSync?.status, "synced");
  assert.equal(ledger.get(c1.id).state, "ready_to_try");
  assert.equal(ledger.get(c2.id).state, "building");

  // Part B: Creating a brand-new ledger during repro must NOT sync on first sync (empty pre-repro snapshot)
  const h2 = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "hit with no pre-repro ledger",
    repro: ["node", "check.mjs"],
    lane: "ui",
    home: f.home,
  });
  const uiLedger = openCommitmentLedger({ teamId: "vibesquad", laneId: "ui" }, { rootDir: f.home });
  let cUi;
  const second = await verifyHit({
    project: "vibesquad",
    id: h2.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    getCurrentStampCommit: () => fixSha,
    run: async () => {
      const added = await uiLedger.add({
        kind: "bug",
        title: "H1 created during repro",
        sourceMsgId: "msg-h1-1f5e-ui",
        sourceIndex: 0,
        previewRef: "feat/k5-try",
      });
      cUi = added.commitment;
      await uiLedger.transition(cUi.id, "building", { previewRef: "feat/k5-try" });
      return { code: 0, timedOut: false };
    },
  });
  assert.deepEqual(second.resolvedBuildRevisions, {});
  assert.equal(second.commitmentSync?.status, "pending");
  assert.ok(second.commitmentSync?.skipped?.includes("stale_build_revision"));
  assert.equal(uiLedger.get(cUi.id).state, "building");
});

test("H2 regression (rn-1f5eca34fa6a): refreshing preview to a new SHA demotes cleanly and requires fresh verification on retry", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { startPreview } = await import("../server/branch-preview.mjs");
  const { reconcileCommitments } = await import("../server/commitments.mjs");

  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    expectedSha: f.branchSha,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });

  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "H2 preview refresh demotion",
    sourceMsgId: "msg-h2-1f5e",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });

  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "repro on branchSha",
    repro: ["node", "check.mjs"],
    commitmentId: c.id,
    lane: "mod",
    home: f.home,
  });

  let runCount = 0;
  const first = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    run: async () => {
      runCount += 1;
      return { code: 0, timedOut: false };
    },
  });
  assert.equal(runCount, 1);
  assert.equal(first.resolvedSha, f.branchSha);
  assert.equal(first.commitmentSync?.status, "synced");
  assert.equal(ledger.get(c.id).state, "ready_to_try");
  assert.equal(ledger.get(c.id).sha, f.branchSha);

  // Land a new commit and refresh the preview to the new SHA
  const newSha = commit(f.repo, "fixed.txt", "ok", "new preview sha");
  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    refresh: true,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });

  // Refresh has already demoted and cleared the stale sha; reconciliation is idempotent.
  const rec = await reconcileCommitments(
    { teamId: "vibesquad", laneId: "mod" },
    { rootDir: f.home, receipt: null },
  );
  assert.deepEqual(rec.demoted, []);
  assert.equal(ledger.get(c.id).state, "building");
  assert.equal(ledger.get(c.id).sha, undefined);

  // Retry via verifyOpenHits must run a fresh repro against newSha and update the ledger binding
  const retried = await verifyOpenHits({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    run: async () => {
      runCount += 1;
      return { code: 0, timedOut: false };
    },
  });
  assert.equal(runCount, 2);
  assert.equal(retried.length, 1);
  assert.equal(retried[0].resolvedSha, newSha);
  assert.equal(retried[0].commitmentSync?.status, "synced");
  assert.equal(ledger.get(c.id).state, "ready_to_try");
  assert.equal(ledger.get(c.id).sha, newSha);
});

test("M1 regression (rn-1f5eca34fa6a): version-only flipBackCommitment and HTTP flip_back require tryOpId and previewId", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");
  const { isOurPreview, readPreview } = await import("../server/branch-preview.mjs");

  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });

  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "M1 require tryOpId and previewId",
    sourceMsgId: "msg-m1-1f5e",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const used = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });

  // Direct version-only flipBackCommitment (omitting expectedTryOpId or expectedPreviewId) is rejected
  await assert.rejects(
    () => flipBackCommitment({
      teamId: "vibesquad",
      laneId: "mod",
      commitmentId: c.id,
      previousVersionId: used.previousPinnedVersionId,
      expectedVersionId: used.versionId,
      repoRoot: f.repo,
      root: f.scratch,
      home: f.home,
    }),
    (err) => err.code === "MISSING_TRY_OP_ID",
  );
  await assert.rejects(
    () => flipBackCommitment({
      teamId: "vibesquad",
      laneId: "mod",
      commitmentId: c.id,
      previousVersionId: used.previousPinnedVersionId,
      expectedVersionId: used.versionId,
      expectedTryOpId: used.tryOpId,
      repoRoot: f.repo,
      root: f.scratch,
      home: f.home,
    }),
    (err) => err.code === "MISSING_PREVIEW_ID",
  );
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, used.versionId);
  assert.equal(isOurPreview(readPreview("vibesquad", "feat/k5-try", { home: f.home })), true);

  // HTTP flip_back without tryOpId or previewId returns 400 and leaves pin + preview intact
  const api = createVibesquadMiddleware(f.base, {
    homeDir: f.home,
    repoRoot: f.repo,
    scratchRoot: f.scratch,
    previewBuild: f.fakeBuild,
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const ownerToken = getLocalToken();
  const postTry = (payload) => fetch(`http://127.0.0.1:${port}/api/commitments/try`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-vibesquad-token": ownerToken },
    body: JSON.stringify(payload),
  });

  const missingTryRes = await postTry({
    action: "flip_back",
    teamId: "vibesquad",
    laneId: "mod",
    id: c.id,
    previousVersionId: used.previousPinnedVersionId,
    versionId: used.versionId,
  });
  assert.equal(missingTryRes.status, 400);
  const missingPreviewRes = await postTry({
    action: "flip_back",
    teamId: "vibesquad",
    laneId: "mod",
    id: c.id,
    previousVersionId: used.previousPinnedVersionId,
    versionId: used.versionId,
    tryOpId: used.tryOpId,
  });
  assert.equal(missingPreviewRes.status, 400);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, used.versionId);
  assert.equal(isOurPreview(readPreview("vibesquad", "feat/k5-try", { home: f.home })), true);

  // Providing both tryOpId and previewId succeeds
  const okRes = await postTry({
    action: "flip_back",
    teamId: "vibesquad",
    laneId: "mod",
    id: c.id,
    previousVersionId: used.previousPinnedVersionId,
    versionId: used.versionId,
    tryOpId: used.tryOpId,
    previewId: used.previewId,
  });
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(okJson.pinRestored, true);
  assert.equal(okJson.stopped.stopped, true);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);
});

test("H1 regression (rn-821dc7e3313d): failed rerun cannot widen the last successful repro candidate snapshot", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c1 } = await ledger.add({
    kind: "bug",
    title: "H1 original candidate",
    sourceMsgId: "msg-h1-821d-1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c1.id, "building", { previewRef: "feat/k5-try" });

  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "candidate snapshot survives a failed rerun",
    repro: ["node", "check.mjs"],
    lane: "mod",
    home: f.home,
  });
  const fixSha = commit(f.repo, "fixed.txt", "ok", "fix h1 821d");
  let c2;
  const first = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    getCurrentStampCommit: () => f.masterSha,
    run: async () => {
      const added = await ledger.add({
        kind: "bug",
        title: "H1 added during successful repro",
        sourceMsgId: "msg-h1-821d-2",
        sourceIndex: 0,
        previewRef: "feat/k5-try",
      });
      c2 = added.commitment;
      await ledger.transition(c2.id, "building", { previewRef: "feat/k5-try" });
      return { code: 0, timedOut: false };
    },
  });
  assert.equal(first.commitmentSync?.status, "pending");
  assert.deepEqual(first.resolvedBuildRevisions, { [c1.id]: 1 });

  const failedRerun = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    getCurrentStampCommit: () => fixSha,
    run: async () => ({ code: 1, timedOut: false }),
  });
  assert.equal(failedRerun.lastVerify.passed, false);
  assert.deepEqual(failedRerun.resolvedBuildRevisions, { [c1.id]: 1 });
  assert.equal(ledger.get(c1.id).state, "ready_to_try");
  assert.equal(ledger.get(c2.id).state, "building");
});

test("H2 regression (rn-821dc7e3313d): refresh recovery verifies the pinned preview SHA instead of a newer branch tip", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "H2 refreshed preview pin",
    sourceMsgId: "msg-h2-821d",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "recovery must use the refreshed preview pin",
    repro: ["node", "check.mjs"],
    commitmentId: c.id,
    lane: "mod",
    home: f.home,
  });

  const first = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    getCurrentStampCommit: () => f.masterSha,
    run: async () => ({ code: 0, timedOut: false }),
  });
  assert.equal(first.resolvedSha, f.branchSha);
  assert.equal(first.commitmentSync?.status, "pending");

  const pinnedSha = commit(f.repo, "fixed.txt", "ok", "refresh preview pin");
  const branchTip = commit(f.repo, "newer.txt", "newer", "advance branch beyond preview pin");
  assert.notEqual(pinnedSha, branchTip);
  let reproSha;
  const retried = await verifyOpenHits({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    getCurrentStampCommit: () => pinnedSha,
    run: async (_argv, cwd) => {
      reproSha = git(cwd, "rev-parse", "HEAD");
      return { code: 0, timedOut: false };
    },
  });
  assert.equal(reproSha, pinnedSha);
  assert.equal(retried.length, 1);
  assert.equal(retried[0].lastVerify.sha, pinnedSha);
  assert.equal(retried[0].resolvedSha, pinnedSha);
  assert.equal(retried[0].commitmentSync?.status, "synced");
  assert.equal(ledger.get(c.id).state, "ready_to_try");
  assert.equal(ledger.get(c.id).sha, pinnedSha);
});

test("M1 regression (rn-821dc7e3313d): explicit active versionId returns previewId for Flip back", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");
  const { readPreview, startPreview } = await import("../server/branch-preview.mjs");
  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "M1 explicit active version",
    sourceMsgId: "msg-m1-821d",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });
  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    expectedSha: f.branchSha,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  const active = readPreview("vibesquad", "feat/k5-try", { home: f.home });
  assert.equal(isOurPreview(active), true);

  const used = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    versionId: active.versionId,
    home: f.home,
  });
  assert.equal(used.versionId, active.versionId);
  assert.equal(used.previewId, active.previewId);

  const flipped = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: used.previousPinnedVersionId,
    expectedVersionId: used.versionId,
    expectedTryOpId: used.tryOpId,
    expectedPreviewId: used.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(flipped.pinRestored, true);
  assert.equal(flipped.stopped.stopped, true);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);
});

test("H1 regression (rn-f3b449c82e9b): failed rerun with lane cannot promote when earlier passing run saved no candidate snapshot", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c1 } = await ledger.add({
    kind: "bug",
    title: "H1 no-snapshot failed rerun",
    sourceMsgId: "msg-h1-f3b4",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c1.id, "building", { previewRef: "feat/k5-try" });

  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "resolved without lane then retried with failing repro and lane",
    repro: ["node", "check.mjs"],
    home: f.home,
  });
  const fixSha = commit(f.repo, "fixed.txt", "ok", "fix h1 f3b4");
  const first = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    run: async () => ({ code: 0, timedOut: false }),
  });
  assert.equal(first.status, "resolved");
  assert.equal(first.resolvedBuildRevisions, undefined);
  assert.equal(first.commitmentSync?.status, "pending");
  assert.equal(ledger.get(c1.id).state, "building");

  const failedRerun = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    lane: "mod",
    buildRevision: 1,
    getCurrentStampCommit: () => fixSha,
    run: async () => ({ code: 1, timedOut: false }),
  });
  assert.equal(failedRerun.lastVerify.passed, false);
  assert.equal(failedRerun.commitmentSync?.status, "pending");
  assert.ok(failedRerun.commitmentSync?.skipped?.includes("missing_candidate_snapshot"));
  assert.equal(ledger.get(c1.id).state, "building");
});

test("M1 regression (rn-f3b449c82e9b): flipBackCommitment restores pin with previewId null when only a stopped preview pin exists", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");
  const { readPreview, startPreview } = await import("../server/branch-preview.mjs");
  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "M1 stopped preview pin",
    sourceMsgId: "msg-m1-f3b4",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });
  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    expectedSha: f.branchSha,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  await stopPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  const persisted = readPreview("vibesquad", "feat/k5-try", { home: f.home });
  assert.equal(isOurPreview(persisted), false);
  assert.ok(persisted?.versionId);

  const used = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    home: f.home,
  });
  assert.equal(used.previewId, null);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, used.versionId);

  const flipped = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: used.previousPinnedVersionId,
    expectedVersionId: used.versionId,
    expectedTryOpId: used.tryOpId,
    expectedPreviewId: used.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(flipped.ok, true);
  assert.equal(flipped.pinRestored, true);
  assert.equal(flipped.stopped.stopped, false);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);
});

test("M2 regression (rn-f3b449c82e9b): successful rerun at buildRevision 2 persists buildRevision 2 with resolvedSha and snapshot", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "M2 rerun buildRevision update",
    sourceMsgId: "msg-m2-f3b4",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });

  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "pending at rev 1 then re-verified at rev 2",
    repro: ["node", "check.mjs"],
    lane: "mod",
    home: f.home,
  });

  const first = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    getCurrentStampCommit: () => f.masterSha,
    run: async () => ({ code: 0, timedOut: false }),
  });
  assert.equal(first.buildRevision, 1);
  assert.deepEqual(first.resolvedBuildRevisions, { [c.id]: 1 });
  assert.equal(first.commitmentSync?.status, "pending");

  await ledger.revise(c.id, { title: "M2 rerun buildRevision update v2" });
  await ledger.hold(c.id);
  await ledger.release(c.id, { state: "building" });
  assert.equal(ledger.get(c.id).buildRevision, 2);

  const fixSha2 = commit(f.repo, "fixed.txt", "ok-v2", "fix m2 rev 2");
  const rerun = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 2,
    getCurrentStampCommit: () => fixSha2,
    run: async () => ({ code: 0, timedOut: false }),
  });
  assert.equal(rerun.resolvedSha, fixSha2);
  assert.equal(rerun.buildRevision, 2);
  assert.deepEqual(rerun.resolvedBuildRevisions, { [c.id]: 2 });
  assert.equal(rerun.commitmentSync?.status, "synced");
  assert.equal(ledger.get(c.id).state, "ready_to_try");
  assert.equal(ledger.get(c.id).buildRevision, 2);
  assert.equal(ledger.get(c.id).sha, fixSha2);
});

test("H1 regression (rn-ff7ec2ee8dd8): refresh demotes stale preview readiness and verify reruns a synced hit at the new SHA", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { startPreview } = await import("../server/branch-preview.mjs");
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "H1 refresh invalidates readiness",
    sourceMsgId: "msg-h1-ff7e",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    expectedSha: f.branchSha,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "synced hit must be verified again after refresh",
    repro: ["node", "check.mjs"],
    commitmentId: c.id,
    lane: "mod",
    home: f.home,
  });
  const detachedHit = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "synced hit without a commitment must also rerun",
    repro: ["node", "check.mjs"],
    lane: "ui",
    home: f.home,
  });

  let runCount = 0;
  const run = async () => {
    runCount += 1;
    return { code: 0, timedOut: false };
  };
  const first = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    run,
  });
  assert.equal(first.commitmentSync?.status, "synced");
  const firstDetached = await verifyHit({
    project: "vibesquad",
    id: detachedHit.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    run,
  });
  assert.equal(firstDetached.commitmentSync?.status, "synced");
  assert.equal(ledger.get(c.id).state, "ready_to_try");
  assert.equal(ledger.get(c.id).sha, f.branchSha);

  const newSha = commit(f.repo, "fixed.txt", "ok", "refresh invalidates old readiness");
  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    refresh: true,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  assert.equal(ledger.get(c.id).state, "building");
  assert.equal(ledger.get(c.id).sha, undefined);

  const retried = await verifyOpenHits({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    run,
  });
  assert.equal(runCount, 4);
  assert.equal(retried.length, 2);
  const retriedBound = retried.find((hit) => hit.id === h.id);
  const retriedDetached = retried.find((hit) => hit.id === detachedHit.id);
  assert.equal(retriedBound?.resolvedSha, newSha);
  assert.equal(retriedBound?.commitmentSync?.status, "synced");
  assert.equal(retriedDetached?.resolvedSha, newSha);
  assert.equal(retriedDetached?.commitmentSync?.status, "synced");
  assert.equal(ledger.get(c.id).state, "ready_to_try");
  assert.equal(ledger.get(c.id).sha, newSha);
});

test("H2 regression (rn-ff7ec2ee8dd8): passing repro cannot use current ledger after the pre-run snapshot read fails", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const ledgerFile = commitmentLedgerPath({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const seed = await ledger.add({
    kind: "bug",
    title: "seed valid ledger schema",
    sourceMsgId: "msg-h2-ff7e-seed",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  const validEmptyDoc = { ...JSON.parse(readFileSync(ledgerFile, "utf8")), commitments: [] };
  assert.ok(seed.commitment.id);
  writeFileSync(ledgerFile, "{not-json");

  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "pre-run ledger read fails",
    repro: ["node", "check.mjs"],
    lane: "mod",
    home: f.home,
  });
  const fixSha = commit(f.repo, "fixed.txt", "ok", "fix h2 ff7e");
  let addedDuringRun;
  const result = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    getCurrentStampCommit: () => fixSha,
    run: async () => {
      writeFileSync(ledgerFile, JSON.stringify(validEmptyDoc, null, 2) + "\n");
      const added = await ledger.add({
        kind: "bug",
        title: "H2 added after snapshot failure",
        sourceMsgId: "msg-h2-ff7e-added",
        sourceIndex: 0,
        previewRef: "feat/k5-try",
      });
      addedDuringRun = added.commitment;
      await ledger.transition(addedDuringRun.id, "building", { previewRef: "feat/k5-try" });
      return { code: 0, timedOut: false };
    },
  });
  assert.ok(addedDuringRun);
  assert.equal(result.status, "resolved");
  assert.equal(result.commitmentSync?.status, "pending");
  assert.ok(result.commitmentSync?.skipped?.includes("missing_candidate_snapshot"));
  assert.equal(ledger.get(addedDuringRun.id).state, "building");
});

test("M1 regression (rn-ff7ec2ee8dd8): Use for me upgrades a legacy running preview with a previewId for Flip back", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");
  const { previewSlug, readPreview, startPreview } = await import("../server/branch-preview.mjs");
  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "M1 legacy running preview",
    sourceMsgId: "msg-m1-ff7e",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });
  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    expectedSha: f.branchSha,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });

  const stateFile = join(f.home, "branch-previews", "vibesquad", `${previewSlug("feat/k5-try")}.json`);
  const legacy = JSON.parse(readFileSync(stateFile, "utf8"));
  delete legacy.previewId;
  writeFileSync(stateFile, JSON.stringify(legacy, null, 2));
  assert.equal(readPreview("vibesquad", "feat/k5-try", { home: f.home }).previewId, undefined);

  const used = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  assert.equal(typeof used.previewId, "string");
  assert.ok(used.previewId.length > 0);
  assert.equal(readPreview("vibesquad", "feat/k5-try", { home: f.home }).previewId, used.previewId);

  const flipped = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: used.previousPinnedVersionId,
    expectedVersionId: used.versionId,
    expectedTryOpId: used.tryOpId,
    expectedPreviewId: used.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(flipped.pinRestored, true);
  assert.equal(flipped.stopped.stopped, true);
});

test("M2 regression (rn-ff7ec2ee8dd8): requested buildRevision change freshly verifies a pending older-revision sync", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "M2 pending revision refresh",
    sourceMsgId: "msg-m2-ff7e",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "pending rev 1 must not replay for rev 2",
    repro: ["node", "check.mjs"],
    commitmentId: c.id,
    lane: "mod",
    home: f.home,
  });

  let runCount = 0;
  const run = async () => {
    runCount += 1;
    return { code: 0, timedOut: false };
  };
  const first = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    getCurrentStampCommit: () => f.masterSha,
    run,
  });
  assert.equal(first.buildRevision, 1);
  assert.equal(first.commitmentSync?.status, "pending");

  await ledger.revise(c.id, { title: "M2 pending revision refresh v2" });
  await ledger.hold(c.id);
  await ledger.release(c.id, { state: "building" });
  assert.equal(ledger.get(c.id).buildRevision, 2);

  const retried = await verifyOpenHits({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 2,
    getCurrentStampCommit: () => f.branchSha,
    run,
  });
  assert.equal(runCount, 2);
  assert.equal(retried.length, 1);
  assert.equal(retried[0].buildRevision, 2);
  assert.equal(retried[0].resolvedSha, f.branchSha);
  assert.equal(retried[0].commitmentSync?.status, "synced");
  assert.equal(ledger.get(c.id).state, "ready_to_try");
  assert.equal(ledger.get(c.id).buildRevision, 2);
});

test("H1 regression (rn-003eeb2b5365): corrupt sibling rolls back healthy demotion and retry demotes repaired ledger", async (t) => {
  const f = makeRepoFixture(t);
  const { startPreview } = await import("../server/branch-preview.mjs");
  const deskLedger = openCommitmentLedger({ teamId: "vibesquad", laneId: "desk" }, { rootDir: f.home });
  const modLedger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });

  const { commitment: cDesk } = await deskLedger.add({
    kind: "work",
    title: "Desk preview commitment",
    sourceMsgId: "msg-h1-desk",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await deskLedger.transition(cDesk.id, "building", { previewRef: "feat/k5-try" });
  await deskLedger.markReady(cDesk.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const { commitment: cMod } = await modLedger.add({
    kind: "work",
    title: "Mod preview commitment",
    sourceMsgId: "msg-h1-mod",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await modLedger.transition(cMod.id, "building", { previewRef: "feat/k5-try" });
  await modLedger.markReady(cMod.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    expectedSha: f.branchSha,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });

  commit(f.repo, "h1-next.txt", "next", "advance branch for H1");
  const deskPath = commitmentLedgerPath({ teamId: "vibesquad", laneId: "desk" }, { rootDir: f.home });
  const deskBackup = readFileSync(deskPath, "utf8");
  writeFileSync(deskPath, "{corrupt-json");

  await assert.rejects(
    () => startPreview({
      project: "vibesquad",
      ref: "feat/k5-try",
      repoRoot: f.repo,
      refresh: true,
      root: f.scratch,
      home: f.home,
      build: f.fakeBuild,
      registerOpts: { homeDir: f.home },
    }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.CORRUPT,
  );
  // Healthy sibling lane ("mod", sorted after "desk") was demoted, then restored by refresh rollback.
  assert.equal(modLedger.get(cMod.id).state, "ready_to_try");
  assert.equal(modLedger.get(cMod.id).sha, f.branchSha);

  // Repair corrupt sibling ledger and retry refresh
  writeFileSync(deskPath, deskBackup);
  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    refresh: true,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  assert.equal(deskLedger.get(cDesk.id).state, "building");
  assert.equal(modLedger.get(cMod.id).state, "building");
});

test("H2 regression (rn-003eeb2b5365): passing rerun with unreadable ledger clears stale snapshot and triggers fresh verify", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "H2 snapshot clearing",
    sourceMsgId: "msg-h2-snap",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });

  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "snapshot must clear when ledger unreadable",
    repro: ["node", "check.mjs"],
    commitmentId: c.id,
    lane: "mod",
    home: f.home,
  });

  let runCount = 0;
  const run = async () => {
    runCount += 1;
    return { code: 0, timedOut: false };
  };

  // Run 1: captures snapshot for buildRevision 1, stays pending due to stamp mismatch
  const first = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    getCurrentStampCommit: () => f.masterSha,
    run,
  });
  assert.equal(first.resolvedBuildRevisions?.[c.id], 1);
  assert.equal(first.commitmentSync?.status, "pending");

  // Bump commitment to buildRevision 2, then make ledger unreadable during Run 2 on a new commit
  await ledger.revise(c.id, { title: "H2 snapshot clearing v2" });
  await ledger.hold(c.id);
  await ledger.release(c.id, { state: "building" });
  const ledgerPath = commitmentLedgerPath({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const ledgerBackup = readFileSync(ledgerPath, "utf8");
  const sha2 = commit(f.repo, "h2-sha2.txt", "2", "second commit");
  writeFileSync(ledgerPath, "{corrupt-json");

  const second = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    run,
  });
  assert.equal(second.resolvedSha, sha2);
  assert.equal(second.resolvedBuildRevisions, undefined);
  assert.equal(second.commitmentSync?.status, "pending");
  assert.ok(second.commitmentSync?.skipped?.includes("missing_candidate_snapshot"));

  // Repair ledger and run verifyOpenHits -> must run fresh repro and promote
  writeFileSync(ledgerPath, ledgerBackup);
  const retried = await verifyOpenHits({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 2,
    getCurrentStampCommit: () => sha2,
    run,
  });
  assert.equal(runCount, 3);
  assert.equal(retried.length, 1);
  assert.equal(retried[0].resolvedBuildRevisions?.[c.id], 2);
  assert.equal(retried[0].commitmentSync?.status, "synced");
  assert.equal(ledger.get(c.id).state, "ready_to_try");
});

test("M1 regression (rn-003eeb2b5365): flipBack restores pin without previewId when explicit version had no matching preview", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");
  const { readPreview, startPreview } = await import("../server/branch-preview.mjs");

  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  const explicitVer = await registerVersion(
    { project: "vibesquad", commit: f.branchSha, kind: "worktree", branch: "feat/k5-try", label: "explicit v2" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });

  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "M1 explicit version flip back",
    sourceMsgId: "msg-m1-explicit",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  // Start a different version's live preview on feat/k5-try
  const runningPreview = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    expectedSha: f.branchSha,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  assert.notEqual(runningPreview.versionId, explicitVer.versionId);

  const used = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    versionId: explicitVer.versionId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  assert.equal(used.previewId, null);
  assert.equal(used.versionId, explicitVer.versionId);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, explicitVer.versionId);

  const flipped = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: used.previousPinnedVersionId,
    expectedVersionId: used.versionId,
    expectedTryOpId: used.tryOpId,
    expectedPreviewId: used.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(flipped.ok, true);
  assert.equal(flipped.pinRestored, true);
  assert.equal(flipped.stopped.stopped, false);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);
  assert.equal(isOurPreview(readPreview("vibesquad", "feat/k5-try", { home: f.home })), true);
});

test("M2 regression (rn-003eeb2b5365): requested buildRevision change freshly verifies a failed older-revision sync", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "M2 failed revision refresh",
    sourceMsgId: "msg-m2-failed",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "failed rev 1 must freshly verify for rev 2",
    repro: ["node", "check.mjs"],
    commitmentId: c.id,
    lane: "mod",
    home: f.home,
  });

  let runCount = 0;
  const run = async () => {
    runCount += 1;
    return { code: 0, timedOut: false };
  };
  const first = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 1,
    syncCommitments: async () => { throw new Error("transient sync failure"); },
    run,
  });
  assert.equal(first.buildRevision, 1);
  assert.equal(first.commitmentSync?.status, "failed");

  await ledger.revise(c.id, { title: "M2 failed revision refresh v2" });
  await ledger.hold(c.id);
  await ledger.release(c.id, { state: "building" });
  assert.equal(ledger.get(c.id).buildRevision, 2);

  const retried = await verifyOpenHits({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    buildRevision: 2,
    getCurrentStampCommit: () => f.branchSha,
    run,
  });
  assert.equal(runCount, 2);
  assert.equal(retried.length, 1);
  assert.equal(retried[0].buildRevision, 2);
  assert.equal(retried[0].commitmentSync?.status, "synced");
  assert.equal(ledger.get(c.id).state, "ready_to_try");
  assert.equal(ledger.get(c.id).buildRevision, 2);
});

test("H1 regression (rn-08d0af7d809f): failed refresh with corrupt sibling ledger preserves old pin", async (t) => {
  const f = makeRepoFixture(t);
  const { readPreview, startPreview } = await import("../server/branch-preview.mjs");

  const initial = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  assert.equal(initial.pinnedSha, f.branchSha);
  assert.equal(isOurPreview(initial), true);

  const sha2 = commit(f.repo, "c.txt", "3", "advance branch");
  const badLedger = commitmentLedgerPath({ teamId: "vibesquad", laneId: "other" }, { rootDir: f.home });
  mkdirSync(join(f.home, "commitments"), { recursive: true });
  writeFileSync(badLedger, "{corrupt json");

  await assert.rejects(
    () => startPreview({
      project: "vibesquad",
      ref: "feat/k5-try",
      repoRoot: f.repo,
      refresh: true,
      root: f.scratch,
      home: f.home,
      build: f.fakeBuild,
      registerOpts: { homeDir: f.home },
    }),
    (err) => err?.code === COMMITMENT_ERROR_CODES.CORRUPT,
  );

  const after = readPreview("vibesquad", "feat/k5-try", { home: f.home });
  assert.equal(after?.pinnedSha, f.branchSha);
  assert.notEqual(after?.pinnedSha, sha2);
  assert.equal(after?.pid, null);
  assert.equal(isOurPreview(after), false);
});

test("H2 regression (rn-08d0af7d809f): concurrent useCommitmentForMe serializes startup and reuses single preview", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "H2 concurrent useCommitmentForMe",
    sourceMsgId: "msg-h2-conc",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  let buildCalls = 0;
  const slowBuild = async (cwd) => {
    buildCalls += 1;
    await new Promise((r) => setTimeout(r, 50));
    await f.fakeBuild(cwd);
  };

  const [a, b] = await Promise.all([
    useCommitmentForMe({
      teamId: "vibesquad",
      laneId: "mod",
      commitmentId: c.id,
      repoRoot: f.repo,
      root: f.scratch,
      home: f.home,
      build: slowBuild,
    }),
    useCommitmentForMe({
      teamId: "vibesquad",
      laneId: "mod",
      commitmentId: c.id,
      repoRoot: f.repo,
      root: f.scratch,
      home: f.home,
      build: slowBuild,
    }),
  ]);

  assert.equal(buildCalls, 1);
  assert.equal(a.versionId, b.versionId);
  assert.equal(a.tryOpId, b.tryOpId);
  assert.equal(a.previewId, b.previewId);
  assert.equal(a.preview.pid, b.preview.pid);
  assert.equal(isOurPreview(a.preview), true);
});

test("H3 regression (rn-08d0af7d809f): resolveHit cannot replay a passing verification without saved candidateSnapshot", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "H3 resolveHit candidateSnapshot gate",
    sourceMsgId: "msg-h3-resolve",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  const h = await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "hit with missing snapshot",
    repro: ["node", "check.mjs"],
    commitmentId: c.id,
    lane: "mod",
    home: f.home,
  });

  const ledgerPath = commitmentLedgerPath({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const backup = readFileSync(ledgerPath, "utf8");
  writeFileSync(ledgerPath, "{corrupt json");
  const sha2 = commit(f.repo, "fixed.txt", "ok", "fix hit");

  const first = await verifyHit({
    project: "vibesquad",
    id: h.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    lane: "mod",
  });
  assert.equal(first.status, "resolved");
  assert.equal(first.resolvedBuildRevisions, undefined);
  assert.equal(first.commitmentSync?.status, "pending");
  assert.ok(first.commitmentSync?.skipped?.includes("missing_candidate_snapshot"));

  // Repair ledger and call resolveHit with a different SHA -> must refuse without candidateSnapshot
  writeFileSync(ledgerPath, backup);
  const sha3 = commit(f.repo, "extra.txt", "more", "later commit");
  const replayed = await resolveHit({
    project: "vibesquad",
    id: h.id,
    resolvedSha: sha3,
    lane: "mod",
    home: f.home,
  });
  assert.equal(replayed.resolvedSha, sha2);
  assert.equal(replayed.commitmentSync?.status, "pending");
  assert.ok(replayed.commitmentSync?.skipped?.includes("missing_candidate_snapshot"));
  assert.equal(ledger.get(c.id).state, "building");
});

test("M1 regression (rn-08d0af7d809f): flipBack restores pin after normal preview stop", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");

  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });

  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "M1 flip back after stop",
    sourceMsgId: "msg-m1-stopped",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const used = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  assert.ok(used.previewId);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, used.versionId);

  const stopped = await stopPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(stopped.stopped, true);

  const flipped = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: used.previousPinnedVersionId,
    expectedVersionId: used.versionId,
    expectedTryOpId: used.tryOpId,
    expectedPreviewId: used.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(flipped.pinRestored, true);
  assert.equal(flipped.restoredVersionId, baseline.versionId);
  assert.equal(flipped.stopped.stopped, false);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);
});

test("M2 regression (rn-08d0af7d809f): new Try on already-selected ordinary pin does not inherit older undo target", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");

  const olderVer = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "older" },
    { homeDir: f.home },
  );
  const targetVer = await registerVersion(
    { project: "vibesquad", commit: f.branchSha, kind: "worktree", branch: "feat/k5-try", label: "target" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", olderVer.versionId, { homeDir: f.home });
  await pinJudgingSession("vibesquad", targetVer.versionId, { homeDir: f.home });

  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "M2 ordinary pin undo isolation",
    sourceMsgId: "msg-m2-ord",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const used = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    versionId: targetVer.versionId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  assert.equal(used.previousPinnedVersionId, targetVer.versionId);

  const flipped = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: used.previousPinnedVersionId,
    expectedVersionId: used.versionId,
    expectedTryOpId: used.tryOpId,
    expectedPreviewId: used.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(flipped.pinRestored, true);
  assert.equal(flipped.restoredVersionId, targetVer.versionId);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, targetVer.versionId);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedTryOpId, null);
});

test("H1 regression (rn-1f37efe97aea): refresh publishes the new stamp before sweeping lane ledgers", async (t) => {
  const f = makeRepoFixture(t);
  const { previewSlug, readPreview, startPreview } = await import("../server/branch-preview.mjs");
  const { withFileLock } = await import("../server/file-lock.mjs");
  const ledgerA = openCommitmentLedger({ teamId: "vibesquad", laneId: "aaa" }, { rootDir: f.home });
  const ledgerZ = openCommitmentLedger({ teamId: "vibesquad", laneId: "zzz" }, { rootDir: f.home });

  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    expectedSha: f.branchSha,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });

  const commitments = [];
  for (const [laneId, ledger] of [["aaa", ledgerA], ["zzz", ledgerZ]]) {
    const { commitment: c } = await ledger.add({
      kind: "bug",
      title: `H1 stamp publication ${laneId}`,
      sourceMsgId: `msg-h1-stamp-${laneId}`,
      sourceIndex: 0,
      previewRef: "feat/k5-try",
    });
    await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
    await ledger.markReady(c.id, {
      buildRevision: 1,
      currentStampCommit: f.branchSha,
      sha: f.branchSha,
      previewRef: "feat/k5-try",
      buildSource: "preview",
    });
    commitments.push(c);
  }

  const newSha = commit(f.repo, "fixed.txt", "ok", "publish refreshed stamp before sweep");
  const ledgerAPath = commitmentLedgerPath({ teamId: "vibesquad", laneId: "aaa" }, { rootDir: f.home });
  const ledgerZPath = commitmentLedgerPath({ teamId: "vibesquad", laneId: "zzz" }, { rootDir: f.home });
  let refreshPromise;
  let promotedDuringSweep;

  await withFileLock(ledgerZPath, async () => {
    const laneASwept = new Promise((resolve) => {
      const watcher = watch(ledgerAPath, () => {
        watcher.close();
        resolve();
      });
    });
    refreshPromise = startPreview({
      project: "vibesquad",
      ref: "feat/k5-try",
      repoRoot: f.repo,
      refresh: true,
      root: f.scratch,
      home: f.home,
      build: f.fakeBuild,
    });
    await laneASwept;

    // Lane aaa has already been swept while refresh is blocked on zzz. An old-SHA hit must not
    // become ready here unless the refreshed stamp is already visible to the ledger guard.
    promotedDuringSweep = await syncResolvedHitToCommitments(
      {
        project: "vibesquad",
        ref: "feat/k5-try",
        resolvedSha: f.branchSha,
        commitmentId: commitments[0].id,
        lane: "aaa",
        buildRevision: 1,
      },
      { home: f.home },
    );
  });

  const refreshed = await refreshPromise;
  assert.equal(refreshed.pinnedSha, newSha);
  assert.equal(readPreview("vibesquad", "feat/k5-try", { home: f.home })?.pinnedSha, newSha);
  assert.equal(promotedDuringSweep.updated.length, 0);
  assert.equal(promotedDuringSweep.skipped[0]?.reason, "stamp_mismatch");
  assert.equal(ledgerA.get(commitments[0].id).state, "building");
  assert.equal(ledgerZ.get(commitments[1].id).state, "building");
});

test("H2 regression (rn-1f37efe97aea): failed refresh leaves no ready playable version or incoming queue entry", async (t) => {
  const f = makeRepoFixture(t);
  const { previewSlug, readPreview, startPreview } = await import("../server/branch-preview.mjs");
  const { getVersionHistory, pinJudgingSession } = await import("../server/playable-versions.mjs");

  const initial = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  await pinJudgingSession("vibesquad", initial.versionId, { homeDir: f.home });
  const before = getVersionHistory("vibesquad", { homeDir: f.home });
  assert.deepEqual(before.session.incomingVersionIds, []);

  const failedSha = commit(f.repo, "c.txt", "3", "failed refresh must not register");
  const badLedger = commitmentLedgerPath({ teamId: "vibesquad", laneId: "other" }, { rootDir: f.home });
  mkdirSync(join(f.home, "commitments"), { recursive: true });
  writeFileSync(badLedger, "{corrupt json");

  await assert.rejects(
    () => startPreview({
      project: "vibesquad",
      ref: "feat/k5-try",
      repoRoot: f.repo,
      refresh: true,
      root: f.scratch,
      home: f.home,
      build: f.fakeBuild,
      registerOpts: { homeDir: f.home },
    }),
    (err) => err?.code === COMMITMENT_ERROR_CODES.CORRUPT,
  );

  const after = getVersionHistory("vibesquad", { homeDir: f.home });
  assert.deepEqual(after.versions.map((v) => v.versionId), before.versions.map((v) => v.versionId));
  assert.equal(after.versions.some((v) => v.commit === failedSha && v.status === "ready"), false);
  assert.deepEqual(after.session.incomingVersionIds, []);
  assert.equal(after.session.pinnedVersionId, initial.versionId);
  const preview = readPreview("vibesquad", "feat/k5-try", { home: f.home });
  assert.equal(preview?.pinnedSha, f.branchSha);
  assert.equal(preview?.versionId, initial.versionId);
  assert.equal(isOurPreview(preview), false);
  const pinPath = join(f.home, "branch-previews", "vibesquad", `${previewSlug("feat/k5-try")}.pin.json`);
  assert.equal(JSON.parse(readFileSync(pinPath, "utf8")).pinnedSha, f.branchSha);
});

test("H3 regression (rn-1f37efe97aea): newer Try on one preview supersedes an older Flip back teardown", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { previewSlug, readPreview } = await import("../server/branch-preview.mjs");
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");
  const { withFileLock } = await import("../server/file-lock.mjs");

  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "H3 superseded flip teardown",
    sourceMsgId: "msg-h3-superseded-flip",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const firstTry = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  const previewStatePath = join(f.home, "branch-previews", "vibesquad", `${previewSlug("feat/k5-try")}.json`);
  let flipPromise;
  let newerTryPromise;

  await withFileLock(previewStatePath, async () => {
    flipPromise = flipBackCommitment({
      teamId: "vibesquad",
      laneId: "mod",
      commitmentId: c.id,
      previousVersionId: firstTry.previousPinnedVersionId,
      expectedVersionId: firstTry.versionId,
      expectedTryOpId: firstTry.tryOpId,
      expectedPreviewId: firstTry.previewId,
      repoRoot: f.repo,
      root: f.scratch,
      home: f.home,
    });
    // Let the older flip restore its pin and block while acquiring the preview teardown lock.
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);

    newerTryPromise = useCommitmentForMe({
      teamId: "vibesquad",
      laneId: "mod",
      commitmentId: c.id,
      repoRoot: f.repo,
      root: f.scratch,
      home: f.home,
      build: f.fakeBuild,
    });
    // Before the fix this Try pins the same live preview while the older flip is still blocked.
    // With coordination it waits for teardown, then starts and pins a replacement preview.
    await new Promise((r) => setTimeout(r, 50));
  });

  const [flipped, newerTry] = await Promise.all([flipPromise, newerTryPromise]);
  assert.equal(flipped.pinRestored, true);
  assert.notEqual(newerTry.tryOpId, firstTry.tryOpId);
  const session = getJudgingSession("vibesquad", { homeDir: f.home });
  assert.equal(session.pinnedVersionId, newerTry.versionId);
  assert.equal(session.pinnedTryOpId, newerTry.tryOpId);
  const active = readPreview("vibesquad", "feat/k5-try", { home: f.home });
  assert.equal(active?.previewId, newerTry.previewId);
  assert.equal(isOurPreview(active), true);
});

test("H4 regression (rn-1f37efe97aea): Flip back preserves a preview still backing the restored pin", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { readPreview, startPreview } = await import("../server/branch-preview.mjs");
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");

  const preview = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  await pinJudgingSession("vibesquad", preview.versionId, { homeDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "H4 ordinary selected preview",
    sourceMsgId: "msg-h4-selected-preview",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const used = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  assert.equal(used.previousPinnedVersionId, preview.versionId);
  assert.equal(used.previewId, preview.previewId);

  const flipped = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: used.previousPinnedVersionId,
    expectedVersionId: used.versionId,
    expectedTryOpId: used.tryOpId,
    expectedPreviewId: used.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(flipped.pinRestored, true);
  assert.equal(flipped.restoredVersionId, preview.versionId);
  assert.equal(flipped.stopped.stopped, false);
  assert.equal(flipped.stopped.reason, "preview_still_pinned");
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, preview.versionId);
  const active = readPreview("vibesquad", "feat/k5-try", { home: f.home });
  assert.equal(active?.previewId, preview.previewId);
  assert.equal(isOurPreview(active), true);
});

test("H1 regression (rn-f076640e8c9d): failed refresh rolls back new-SHA promotion and restores original readiness", async (t) => {
  const f = makeRepoFixture(t);
  const { readPreview, startPreview } = await import("../server/branch-preview.mjs");
  const { withFileLock } = await import("../server/file-lock.mjs");
  const ledgerA = openCommitmentLedger({ teamId: "vibesquad", laneId: "aaa" }, { rootDir: f.home });
  const ledgerZ = openCommitmentLedger({ teamId: "vibesquad", laneId: "zzz" }, { rootDir: f.home });

  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    expectedSha: f.branchSha,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });

  const { commitment: cA } = await ledgerA.add({
    kind: "bug",
    title: "H1 promoted during failed refresh",
    sourceMsgId: "msg-h1-f076-a",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledgerA.transition(cA.id, "building", { previewRef: "feat/k5-try" });
  await ledgerA.markReady(cA.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });
  const { commitment: cZ } = await ledgerZ.add({
    kind: "bug",
    title: "H1 corrupt sibling blocks refresh rollback",
    sourceMsgId: "msg-h1-f076-z",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledgerZ.transition(cZ.id, "building", { previewRef: "feat/k5-try" });

  const newSha = commit(f.repo, "fixed.txt", "ok", "uncommitted refresh SHA");
  const ledgerAPath = commitmentLedgerPath({ teamId: "vibesquad", laneId: "aaa" }, { rootDir: f.home });
  const ledgerZPath = commitmentLedgerPath({ teamId: "vibesquad", laneId: "zzz" }, { rootDir: f.home });
  let refreshPromise;
  let promotedDuringSweep;

  await withFileLock(ledgerZPath, async () => {
    // The sibling failure happens only after the healthy lane has been swept and promoted at newSha.
    writeFileSync(ledgerZPath, "{corrupt-json");
    const laneASwept = new Promise((resolve) => {
      const watcher = watch(ledgerAPath, () => {
        watcher.close();
        resolve();
      });
    });
    refreshPromise = startPreview({
      project: "vibesquad",
      ref: "feat/k5-try",
      repoRoot: f.repo,
      refresh: true,
      root: f.scratch,
      home: f.home,
      build: f.fakeBuild,
      registerOpts: { homeDir: f.home },
    });
    await laneASwept;

    promotedDuringSweep = await syncResolvedHitToCommitments(
      {
        project: "vibesquad",
        ref: "feat/k5-try",
        resolvedSha: newSha,
        commitmentId: cA.id,
        lane: "aaa",
        buildRevision: 1,
      },
      { home: f.home },
    );
    assert.equal(promotedDuringSweep.updated.length, 1);
    assert.equal(ledgerA.get(cA.id).state, "ready_to_try");
    assert.equal(ledgerA.get(cA.id).sha, newSha);
  });

  await assert.rejects(
    () => refreshPromise,
    (err) => err?.code === COMMITMENT_ERROR_CODES.CORRUPT,
  );
  assert.equal(readPreview("vibesquad", "feat/k5-try", { home: f.home })?.pinnedSha, f.branchSha);
  assert.equal(ledgerA.get(cA.id).state, "ready_to_try");
  assert.equal(ledgerA.get(cA.id).sha, f.branchSha);
  assert.equal(ledgerA.get(cA.id).buildSource, "preview");
});

test("H2 regression (rn-f076640e8c9d): badge failure before registration leaves no dead ready version", async (t) => {
  const f = makeRepoFixture(t);
  const { readPreview, startPreview } = await import("../server/branch-preview.mjs");
  const { getVersionHistory, pinJudgingSession } = await import("../server/playable-versions.mjs");

  const initial = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  await pinJudgingSession("vibesquad", initial.versionId, { homeDir: f.home });
  const before = getVersionHistory("vibesquad", { homeDir: f.home });
  assert.deepEqual(before.session.incomingVersionIds, []);

  const failedSha = commit(f.repo, "c.txt", "3", "badge failure must not register");
  mkdirSync(join(f.home, "preview-hits"), { recursive: true });
  // Syntactically valid but malformed: resolvedSince -> listHits throws while generating the return badge.
  writeFileSync(join(f.home, "preview-hits", "vibesquad.json"), JSON.stringify({ schemaVersion: 1, project: "vibesquad" }));

  await assert.rejects(
    () => startPreview({
      project: "vibesquad",
      ref: "feat/k5-try",
      repoRoot: f.repo,
      refresh: true,
      root: f.scratch,
      home: f.home,
      build: f.fakeBuild,
      registerOpts: { homeDir: f.home },
    }),
    (err) => err instanceof TypeError,
  );

  const after = getVersionHistory("vibesquad", { homeDir: f.home });
  assert.deepEqual(after.versions.map((v) => v.versionId), before.versions.map((v) => v.versionId));
  assert.equal(after.versions.some((v) => v.commit === failedSha && v.status === "ready"), false);
  assert.deepEqual(after.session.incomingVersionIds, []);
  assert.equal(after.session.pinnedVersionId, initial.versionId);
  const preview = readPreview("vibesquad", "feat/k5-try", { home: f.home });
  assert.equal(preview?.pinnedSha, f.branchSha);
  assert.equal(preview?.versionId, initial.versionId);
  assert.equal(isOurPreview(preview), false);
});

test("H3 regression (rn-f076640e8c9d): ordinary pin during blocked Flip back teardown preserves the live preview", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { previewSlug, readPreview } = await import("../server/branch-preview.mjs");
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");
  const { storePath } = await import("../server/playable-store.mjs");
  const { withFileLock } = await import("../server/file-lock.mjs");

  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "H3 ordinary pin supersedes flip teardown",
    sourceMsgId: "msg-h3-f076-ordinary-pin",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const firstTry = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  const previewStatePath = join(f.home, "branch-previews", "vibesquad", `${previewSlug("feat/k5-try")}.json`);
  const versionsPath = storePath("vibesquad", "versions", { homeDir: f.home });
  let flipPromise;

  await withFileLock(previewStatePath, async () => {
    const pinRestored = new Promise((resolve) => {
      const watcher = watch(versionsPath, () => {
        if (getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId === baseline.versionId) {
          watcher.close();
          resolve();
        }
      });
    });
    flipPromise = flipBackCommitment({
      teamId: "vibesquad",
      laneId: "mod",
      commitmentId: c.id,
      previousVersionId: firstTry.previousPinnedVersionId,
      expectedVersionId: firstTry.versionId,
      expectedTryOpId: firstTry.tryOpId,
      expectedPreviewId: firstTry.previewId,
      repoRoot: f.repo,
      root: f.scratch,
      home: f.home,
    });
    await pinRestored;

    // This is the same ordinary judging write used by POST /__vibesquad/versions/session/pin.
    await pinJudgingSession("vibesquad", firstTry.versionId, { homeDir: f.home });
    assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, firstTry.versionId);
    assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedTryOpId, null);
  });

  const flipped = await flipPromise;
  assert.equal(flipped.pinRestored, true);
  assert.equal(flipped.stopped.stopped, false);
  assert.equal(flipped.stopped.reason, "preview_still_pinned");
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, firstTry.versionId);
  const active = readPreview("vibesquad", "feat/k5-try", { home: f.home });
  assert.equal(active?.previewId, firstTry.previewId);
  assert.equal(isOurPreview(active), true);
});

test("H1 regression (rn-a7f433976c44): failed refresh restores readiness demoted from the original SHA", async (t) => {
  const f = makeRepoFixture(t);
  const { readPreview, startPreview } = await import("../server/branch-preview.mjs");
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "aaa" }, { rootDir: f.home });

  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "H1 restore original readiness",
    sourceMsgId: "msg-h1-a7f4-restore",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const newSha = commit(f.repo, "fixed.txt", "ok", "failed refresh restore readiness");
  const badLedger = commitmentLedgerPath({ teamId: "vibesquad", laneId: "zzz" }, { rootDir: f.home });
  mkdirSync(join(f.home, "commitments"), { recursive: true });
  writeFileSync(badLedger, "{corrupt-json");
  await assert.rejects(
    () => startPreview({
      project: "vibesquad",
      ref: "feat/k5-try",
      repoRoot: f.repo,
      refresh: true,
      root: f.scratch,
      home: f.home,
      build: f.fakeBuild,
      registerOpts: { homeDir: f.home },
    }),
    (err) => err?.code === COMMITMENT_ERROR_CODES.CORRUPT,
  );

  const restored = ledger.get(c.id);
  assert.equal(readPreview("vibesquad", "feat/k5-try", { home: f.home })?.pinnedSha, f.branchSha);
  assert.notEqual(f.branchSha, newSha);
  assert.equal(restored.state, "ready_to_try");
  assert.equal(restored.sha, f.branchSha);
  assert.equal(restored.buildSource, "preview");
});

test("H2 regression (rn-a7f433976c44): final preview-state EIO rolls back the registered version and queue entry", async (t) => {
  const f = makeRepoFixture(t);
  const { previewSlug, readPreview, startPreview } = await import("../server/branch-preview.mjs");
  const { getVersionHistory, pinJudgingSession } = await import("../server/playable-versions.mjs");
  const fs = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");

  const initial = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  await pinJudgingSession("vibesquad", initial.versionId, { homeDir: f.home });
  const failedSha = commit(f.repo, "fixed.txt", "ok", "final state write failure");
  const statePath = join(f.home, "branch-previews", "vibesquad", `${previewSlug("feat/k5-try")}.json`);
  const realWrite = fs.default.writeFileSync;
  fs.default.writeFileSync = function (path, data, ...rest) {
    if (typeof path === "string" && path === statePath) {
      throw Object.assign(new Error("injected final preview-state write failure"), { code: "EIO" });
    }
    return realWrite.call(fs.default, path, data, ...rest);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      () => startPreview({
        project: "vibesquad",
        ref: "feat/k5-try",
        repoRoot: f.repo,
        refresh: true,
        root: f.scratch,
        home: f.home,
        build: f.fakeBuild,
        registerOpts: { homeDir: f.home },
      }),
      (err) => err?.code === "EIO",
    );
  } finally {
    fs.default.writeFileSync = realWrite;
    syncBuiltinESMExports();
  }

  const after = getVersionHistory("vibesquad", { homeDir: f.home });
  assert.equal(after.versions.some((v) => v.commit === failedSha), false);
  assert.deepEqual(after.session.incomingVersionIds, []);
  assert.equal(after.session.pinnedVersionId, initial.versionId);
  assert.equal(readPreview("vibesquad", "feat/k5-try", { home: f.home })?.pinnedSha, f.branchSha);
});

test("H3 regression (rn-a7f433976c44): ordinary pin cannot select a preview stopped by Flip back", async (t) => {
  const f = makeRepoFixture(t);
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { readPreview, startPreview } = await import("../server/branch-preview.mjs");
  const { getVersion, pinJudgingSession } = await import("../server/playable-versions.mjs");

  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "H3 stopped preview ordinary pin",
    sourceMsgId: "msg-h3-a7f4-stopped-pin",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });
  const used = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  const flipped = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: used.previousPinnedVersionId,
    expectedVersionId: used.versionId,
    expectedTryOpId: used.tryOpId,
    expectedPreviewId: used.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(flipped.stopped.stopped, true);
  assert.equal(isOurPreview(readPreview("vibesquad", "feat/k5-try", { home: f.home })), false);

  await assert.rejects(
    () => pinJudgingSession("vibesquad", used.versionId, { homeDir: f.home }),
    (err) => err?.code === "VERSION_NOT_READY",
  );
  assert.equal(getVersion("vibesquad", used.versionId, { homeDir: f.home }).status, "pruned");
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);

  // A deliberate restart reactivates the persistently pinned version and makes it selectable again.
  const restarted = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  assert.equal(restarted.versionId, used.versionId);
  assert.equal(getVersion("vibesquad", used.versionId, { homeDir: f.home }).status, "ready");
  await pinJudgingSession("vibesquad", used.versionId, { homeDir: f.home });
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, used.versionId);
});

test("H1 regression (rn-2546cd628d43): reconciliation keeps original readiness against a provisional refresh stamp", async (t) => {
  const f = makeRepoFixture(t);
  const { previewSlug, readPreview, startPreview } = await import("../server/branch-preview.mjs");
  const { reconcileCommitments } = await import("../server/commitments.mjs");
  const { withFileLock } = await import("../server/file-lock.mjs");
  const blockerLedger = openCommitmentLedger({ teamId: "vibesquad", laneId: "aaa" }, { rootDir: f.home });
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });

  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  const { commitment: blocker } = await blockerLedger.add({
    kind: "work",
    title: "H1 provisional refresh sweep blocker",
    sourceMsgId: "msg-h1-2546-blocker",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  assert.ok(blocker.id);
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "H1 reconciliation during provisional refresh",
    sourceMsgId: "msg-h1-2546-reconcile",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const newSha = commit(f.repo, "fixed.txt", "ok", "provisional refresh reconciliation");
  const badLedger = commitmentLedgerPath({ teamId: "vibesquad", laneId: "zzz" }, { rootDir: f.home });
  writeFileSync(badLedger, "{corrupt-json");
  const blockerPath = commitmentLedgerPath({ teamId: "vibesquad", laneId: "aaa" }, { rootDir: f.home });
  const pinPath = join(f.home, "branch-previews", "vibesquad", `${previewSlug("feat/k5-try")}.pin.json`);
  let refreshPromise;
  let during;
  let reconciliation;

  await withFileLock(blockerPath, async () => {
    const provisionalPin = new Promise((resolve) => {
      const watcher = watch(pinPath, () => {
        try {
          if (JSON.parse(readFileSync(pinPath, "utf8")).pinnedSha !== newSha) return;
        } catch {
          return;
        }
        watcher.close();
        resolve();
      });
    });
    refreshPromise = startPreview({
      project: "vibesquad",
      ref: "feat/k5-try",
      repoRoot: f.repo,
      refresh: true,
      root: f.scratch,
      home: f.home,
      build: f.fakeBuild,
      registerOpts: { homeDir: f.home },
    });
    await provisionalPin;

    // The refresh is blocked on aaa, before its sweep reaches mod. Reconciliation must validate
    // the original commitment against the committed old SHA, not the provisional new stamp.
    reconciliation = await reconcileCommitments(
      { teamId: "vibesquad", laneId: "mod" },
      { rootDir: f.home, receipt: null },
    );
    during = ledger.get(c.id);
  });

  await assert.rejects(
    () => refreshPromise,
    (err) => err?.code === COMMITMENT_ERROR_CODES.CORRUPT,
  );
  assert.equal(reconciliation.demoted.some((entry) => entry.id === c.id), false);
  assert.equal(during.state, "ready_to_try");
  assert.equal(during.sha, f.branchSha);
  const restored = ledger.get(c.id);
  assert.equal(restored.state, "ready_to_try");
  assert.equal(restored.sha, f.branchSha);
  assert.equal(restored.buildSource, "preview");
  assert.equal(readPreview("vibesquad", "feat/k5-try", { home: f.home })?.pinnedSha, f.branchSha);
});

test("H2 regression (rn-2546cd628d43): failed first start rolls back new-SHA promotions without a prior pin", async (t) => {
  const f = makeRepoFixture(t);
  const { readPreview, startPreview } = await import("../server/branch-preview.mjs");
  const { withFileLock } = await import("../server/file-lock.mjs");
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "aaa" }, { rootDir: f.home });
  const badLaneLedger = openCommitmentLedger({ teamId: "vibesquad", laneId: "zzz" }, { rootDir: f.home });

  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "H2 first-start promotion rollback",
    sourceMsgId: "msg-h2-2546-first-start",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.masterSha,
    sha: f.masterSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });
  const { commitment: badLaneCommitment } = await badLaneLedger.add({
    kind: "work",
    title: "H2 first-start corrupt sibling",
    sourceMsgId: "msg-h2-2546-corrupt",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  assert.ok(badLaneCommitment.id);

  const ledgerPath = commitmentLedgerPath({ teamId: "vibesquad", laneId: "aaa" }, { rootDir: f.home });
  const badLedgerPath = commitmentLedgerPath({ teamId: "vibesquad", laneId: "zzz" }, { rootDir: f.home });
  let startPromise;
  let promotedDuringSweep;

  await withFileLock(badLedgerPath, async () => {
    writeFileSync(badLedgerPath, "{corrupt-json");
    const laneSwept = new Promise((resolve) => {
      const watcher = watch(ledgerPath, () => {
        watcher.close();
        resolve();
      });
    });
    startPromise = startPreview({
      project: "vibesquad",
      ref: "feat/k5-try",
      repoRoot: f.repo,
      root: f.scratch,
      home: f.home,
      build: f.fakeBuild,
      registerOpts: { homeDir: f.home },
    });
    await laneSwept;

    promotedDuringSweep = await syncResolvedHitToCommitments(
      {
        project: "vibesquad",
        ref: "feat/k5-try",
        resolvedSha: f.branchSha,
        commitmentId: c.id,
        lane: "aaa",
        buildRevision: 1,
      },
      { home: f.home },
    );
    assert.equal(promotedDuringSweep.updated.length, 1);
    assert.equal(ledger.get(c.id).sha, f.branchSha);
  });

  await assert.rejects(
    () => startPromise,
    (err) => err?.code === COMMITMENT_ERROR_CODES.CORRUPT,
  );
  assert.equal(readPreview("vibesquad", "feat/k5-try", { home: f.home }), null);
  const rolledBack = ledger.get(c.id);
  assert.equal(rolledBack.state, "building");
  assert.equal(rolledBack.sha, undefined);
  assert.equal(rolledBack.buildSource, undefined);
});

test("H3 regression (rn-2546cd628d43): failed same-SHA restart preserves reused version and original readiness", async (t) => {
  const f = makeRepoFixture(t);
  const { previewSlug, readPreview, startPreview } = await import("../server/branch-preview.mjs");
  const { getVersion, pinJudgingSession } = await import("../server/playable-versions.mjs");
  const fs = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });

  const initial = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  await pinJudgingSession("vibesquad", initial.versionId, { homeDir: f.home });
  await stopPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "H3 same-SHA restart rollback",
    sourceMsgId: "msg-h3-2546-same-sha",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const statePath = join(f.home, "branch-previews", "vibesquad", `${previewSlug("feat/k5-try")}.json`);
  const realWrite = fs.default.writeFileSync;
  fs.default.writeFileSync = function (path, data, ...rest) {
    if (typeof path === "string" && path === statePath) {
      throw Object.assign(new Error("injected same-SHA restart failure"), { code: "EIO" });
    }
    return realWrite.call(fs.default, path, data, ...rest);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      () => startPreview({
        project: "vibesquad",
        ref: "feat/k5-try",
        repoRoot: f.repo,
        root: f.scratch,
        home: f.home,
        build: f.fakeBuild,
        registerOpts: { homeDir: f.home },
      }),
      (err) => err?.code === "EIO",
    );
  } finally {
    fs.default.writeFileSync = realWrite;
    syncBuiltinESMExports();
  }

  const restored = ledger.get(c.id);
  assert.equal(restored.state, "ready_to_try");
  assert.equal(restored.sha, f.branchSha);
  assert.equal(restored.buildSource, "preview");
  assert.equal(getVersion("vibesquad", initial.versionId, { homeDir: f.home }).status, "ready");
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, initial.versionId);
  assert.equal(readPreview("vibesquad", "feat/k5-try", { home: f.home })?.versionId, initial.versionId);
});

test("s0 H1 regression (idea-3109): Use for me from synced runtime resolves source checkout from build-stamp.json", async (t) => {
  const f = makeRepoFixture(t);
  const runtimeDir = join(f.base, "synced-runtime");
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(
    join(runtimeDir, "build-stamp.json"),
    JSON.stringify({ commit: f.branchSha, builtAt: new Date().toISOString(), repo: join(f.repo, ".git") }),
  );

  const api = createVibesquadMiddleware(runtimeDir, {
    homeDir: f.home,
    scratchRoot: f.scratch,
    previewBuild: f.fakeBuild,
    backend: { listAgents: async () => [] },
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const port = server.address().port;
  const tryUrl = `http://127.0.0.1:${port}/api/commitments/try`;
  const ownerHeaders = { "x-vibesquad-token": getLocalToken(), "content-type": "application/json" };
  const postTry = (body) => fetch(tryUrl, { method: "POST", headers: ownerHeaders, body: JSON.stringify(body) });

  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "Synced runtime Try",
    sourceMsgId: "msg-s0-h1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const useRes = await postTry({ action: "use_for_me", teamId: "vibesquad", laneId: "mod", id: c.id });
  assert.equal(useRes.status, 200);
  const useJson = await useRes.json();
  assert.equal(useJson.ok, true);
  assert.ok(useJson.versionId);

  const flipRes = await postTry({
    action: "flip_back",
    teamId: "vibesquad",
    laneId: "mod",
    id: c.id,
    versionId: useJson.versionId,
    tryOpId: useJson.tryOpId,
    previewId: useJson.previewId,
  });
  assert.equal(flipRes.status, 200);
  const flipJson = await flipRes.json();
  assert.equal(flipJson.stopped.stopped, true);
});

test("s0 M1 regression (idea-3109): releasing a held preview commitment verifies preview stamp, not runtime stamp", async (t) => {
  const f = makeRepoFixture(t);
  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  t.after(() => stopPreview({ project: "vibesquad", ref: "feat/k5-try", repoRoot: f.repo, root: f.scratch, home: f.home }));

  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "Held preview commitment",
    sourceMsgId: "msg-s0-m1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });
  await ledger.hold(c.id);

  // Release with a different runtime SHA: preview stamp still matches, so it must return ready_to_try.
  const { commitment: released } = await ledger.release(c.id, {}, {
    currentStampCommit: f.masterSha,
  });
  assert.equal(released.state, "ready_to_try");
  assert.equal(released.buildSource, "preview");
  assert.equal(released.sha, f.branchSha);
});

test("s0 M2 regression (idea-3109): distinct commitments trying the same version get distinct tryOpIds", async (t) => {
  const f = makeRepoFixture(t);
  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });
  t.after(() => stopPreview({ project: "vibesquad", ref: "feat/k5-try", repoRoot: f.repo, root: f.scratch, home: f.home }));

  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c1 } = await ledger.add({
    kind: "work",
    title: "Commitment 1 on shared preview",
    sourceMsgId: "msg-s0-m2-1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  const { commitment: c2 } = await ledger.add({
    kind: "work",
    title: "Commitment 2 on shared preview",
    sourceMsgId: "msg-s0-m2-2",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  for (const c of [c1, c2]) {
    await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
    await ledger.markReady(c.id, {
      buildRevision: 1,
      currentStampCommit: f.branchSha,
      sha: f.branchSha,
      previewRef: "feat/k5-try",
      buildSource: "preview",
    });
  }

  const try1 = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c1.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  const try2 = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c2.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  assert.equal(try2.versionId, try1.versionId);
  assert.notEqual(try2.tryOpId, try1.tryOpId);

  // Earlier flip_back from c1 must NOT undo c2's newer Try.
  const staleFlip = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c1.id,
    previousVersionId: try1.previousPinnedVersionId,
    expectedVersionId: try1.versionId,
    expectedTryOpId: try1.tryOpId,
    expectedPreviewId: try1.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(staleFlip.pinRestored, false);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, try2.versionId);

  // Flip_back from c2 DOES restore baseline.
  const validFlip = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c2.id,
    previousVersionId: try2.previousPinnedVersionId,
    expectedVersionId: try2.versionId,
    expectedTryOpId: try2.tryOpId,
    expectedPreviewId: try2.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(validFlip.pinRestored, true);
  assert.equal(validFlip.restoredVersionId, baseline.versionId);
});

test("s0 M3 regression (idea-3109): flipBackCommitment restores stored previousPinnedVersionId when previousVersionId is omitted", async (t) => {
  const f = makeRepoFixture(t);
  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });
  t.after(() => stopPreview({ project: "vibesquad", ref: "feat/k5-try", repoRoot: f.repo, root: f.scratch, home: f.home }));

  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "Omitted previousVersionId flip back",
    sourceMsgId: "msg-s0-m3",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const tried = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  assert.equal(tried.previousPinnedVersionId, baseline.versionId);

  const flipped = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    expectedVersionId: tried.versionId,
    expectedTryOpId: tried.tryOpId,
    expectedPreviewId: tried.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(flipped.pinRestored, true);
  assert.equal(flipped.restoredVersionId, baseline.versionId);
  assert.equal(flipped.session.pinnedVersionId, baseline.versionId);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);
});

test("s0 R2 H1 regression (idea-3109): releaseCommitment validates final previewRef stamp under ledger lock", async (t) => {
  const f = makeRepoFixture(t);
  git(f.repo, "checkout", "-q", "-b", "feat/k5-b");
  const branchBSha = commit(f.repo, "c.txt", "3", "branch b");
  git(f.repo, "checkout", "-q", "feat/k5-try");
  assert.notEqual(branchBSha, f.branchSha);

  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  t.after(() => stopPreview({ project: "vibesquad", ref: "feat/k5-try", repoRoot: f.repo, root: f.scratch, home: f.home }));

  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "Held preview ref swap",
    sourceMsgId: "msg-s0-r2-h1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });
  await ledger.hold(c.id, { waitReason: "pause" });

  // Swapping previewRef to feat/k5-b (which has no preview stamp) must NOT restore ready_to_try.
  await assert.rejects(
    () => ledger.release(c.id, { state: "ready_to_try", previewRef: "feat/k5-b" }, { currentStampCommit: f.masterSha }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  assert.equal(ledger.get(c.id).state, "held");
  assert.equal(ledger.get(c.id).previewRef, "feat/k5-try");

  // Default release with swapped unverified previewRef must demote to building instead of persisting ready_to_try.
  const released = await ledger.release(c.id, { previewRef: "feat/k5-b" }, { currentStampCommit: f.masterSha });
  assert.equal(released.commitment.state, "building");
  assert.equal(released.commitment.previewRef, "feat/k5-b");
  assert.equal(ledger.get(c.id).state, "building");
});

test("s0 R2 M1 regression (idea-3109): Try at rev 1 and rev 2 sharing version get distinct tryOpId so delayed rev 1 flip-back cannot undo rev 2", async (t) => {
  const f = makeRepoFixture(t);
  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });
  t.after(() => stopPreview({ project: "vibesquad", ref: "feat/k5-try", repoRoot: f.repo, root: f.scratch, home: f.home }));

  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "Same version across revisions",
    sourceMsgId: "msg-s0-r2-m1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const try1 = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });

  // Revise commitment to rev 2, start rev 2 build, and mark ready with the same SHA/version.
  await ledger.revise(c.id, { title: "Same version across revisions (rev 2)" });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  const r2 = await ledger.markReady(c.id, {
    buildRevision: 2,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });
  assert.equal(r2.ready, true);

  const try2 = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });

  assert.equal(try2.versionId, try1.versionId);
  assert.notEqual(try2.tryOpId, try1.tryOpId);

  // Delayed Flip back from rev 1 must NOT undo rev 2's Try.
  const staleFlip = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: try1.previousPinnedVersionId,
    expectedVersionId: try1.versionId,
    expectedTryOpId: try1.tryOpId,
    expectedPreviewId: try1.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(staleFlip.pinRestored, false);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, try2.versionId);
});

test("s0 R2 M2 regression (idea-3109): verifyOpenHits with explicit new buildRevision triggers fresh verification on first call", async (t) => {
  const f = makeRepoFixture(t);
  const fixedSha = commit(f.repo, "fixed.txt", "ok", "fix repro");

  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "Re-verify synced hit at rev 2",
    sourceMsgId: "msg-s0-r2-m2",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });

  await addHit({
    project: "vibesquad",
    ref: "feat/k5-try",
    sha: f.branchSha,
    text: "needs fix",
    repro: ["node", "check.mjs"],
    lane: "mod",
    commitmentId: c.id,
    home: f.home,
  });

  // First verify resolves and syncs rev 1.
  const first = await verifyOpenHits({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    lane: "mod",
    buildRevision: 1,
    getCurrentStampCommit: () => fixedSha,
  });
  assert.equal(first.length, 1);
  assert.equal(first[0].commitmentSync?.status, "synced");
  assert.equal(ledger.get(c.id).state, "ready_to_try");

  // Revise commitment to rev 2 and start rev 2 build.
  await ledger.revise(c.id, { title: "Re-verify synced hit at rev 2 (revised)" });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  assert.equal(ledger.get(c.id).revision, 2);
  assert.equal(ledger.get(c.id).buildRevision, 2);
  assert.equal(ledger.get(c.id).state, "building");

  // Single verifyOpenHits call with explicit buildRevision: 2 must re-run repro and sync rev 2 immediately.
  let reproRuns = 0;
  const second = await verifyOpenHits({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    lane: "mod",
    buildRevision: 2,
    getCurrentStampCommit: () => fixedSha,
    run: async () => {
      reproRuns += 1;
      return { code: 0, timedOut: false };
    },
  });
  assert.equal(reproRuns, 1);
  assert.equal(second.length, 1);
  assert.equal(second[0].buildRevision, 2);
  assert.equal(second[0].commitmentSync?.status, "synced");
  assert.equal(ledger.get(c.id).state, "ready_to_try");
  assert.equal(ledger.get(c.id).buildRevision, 2);
});

test("s0 R2 M3 regression (idea-3109): HTTP propose_for_master reconciles active scheduler work when proposal build grant becomes stale", async (t) => {
  const f = makeRepoFixture(t);
  const { authorizeProposalBuild, upsertProposal } = await import("../server/proposals.mjs");
  const { allocateSlots, createWork, getWork } = await import("../server/studio-scheduler.mjs");

  writeFileSync(join(f.home, "teams.json"), JSON.stringify({
    teams: [{ id: "vibesquad", paths: [f.repo], lanes: [{ id: "mod", controller: "one-chat" }] }],
  }));

  const owner = { kind: "owner", id: "owner" };
  upsertProposal("vibesquad", "mod", {
    id: "prop-master",
    title: "Master proposal",
    promise: {
      kind: "deliver",
      direction: "Ship cleanly",
      accountableLead: "lead-1",
      completionCondition: "All tests pass",
      acceptanceScene: "Feature works live",
      spendingLimit: { maxUsd: 10 },
    },
  }, owner, f.repo);
  authorizeProposalBuild("vibesquad", "mod", { proposalId: "prop-master", revision: 1, targetSha: f.masterSha }, owner, f.repo);

  const schedOpts = { homeDir: f.home, rootDir: f.repo, appendLog() {}, releaseWorkersFn() {} };
  const { workId } = await createWork({
    project: "vibesquad",
    lane: "mod",
    kind: "deliver",
    promiseRef: "proposal:prop-master",
    nextAction: "Build authorized proposal",
    directionRef: "decision-1",
  }, schedOpts);
  await allocateSlots(schedOpts);
  assert.equal(getWork(workId, schedOpts).state, "active");

  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "Updated commitment for master",
    sourceMsgId: "msg-s0-r2-m3",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const mw = createVibesquadMiddleware(f.repo, {
    homeDir: f.home,
    scratchRoot: f.scratch,
    appendLog() {},
    releaseWorkersFn() {},
  });
  const srv = createServer((req, res) => mw(req, res, () => { res.statusCode = 404; res.end(); }));
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => srv.close());
  const { port } = srv.address();
  const resp = await fetch(`http://127.0.0.1:${port}/api/commitments`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-vibesquad-token": getLocalToken() },
    body: JSON.stringify({
      action: "propose_for_master",
      teamId: "vibesquad",
      laneId: "mod",
      id: c.id,
      proposalId: "prop-master",
      summary: "Updated proposal summary makes rev 1 grant stale",
    }),
  });
  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.equal(body.ok, true);
  assert.equal(body.proposal.id, "prop-master");
  assert.equal(body.proposal.revision, 2);

  // Active scheduler work bound to rev 1 must have been drained by reconciliation.
  const updatedWork = getWork(workId, schedOpts);
  assert.notEqual(updatedWork.state, "active");
});

test("H3 regression (rn-d90e8f1ff564): runtime stamp mismatch retains build SHA and rejects a different SHA at the same revision", async (t) => {
  const f = makeRepoFixture(t);
  const { reconcileCommitments } = await import("../server/commitments.mjs");
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "H3 runtime reconciliation SHA binding",
    sourceMsgId: "msg-h3-d90e-runtime",
    sourceIndex: 0,
  });
  await ledger.transition(c.id, "building");
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
  });

  await reconcileCommitments(
    { teamId: "vibesquad", laneId: "mod" },
    { rootDir: f.home, currentStampCommit: f.masterSha },
  );
  const demoted = ledger.get(c.id);
  assert.equal(demoted.state, "building");
  assert.equal(demoted.sha, f.branchSha);
  assert.equal(demoted.buildRevision, 1);

  const wrongRuntime = await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.masterSha,
    sha: f.masterSha,
  });
  assert.equal(wrongRuntime.ready, false);
  assert.equal(wrongRuntime.reason, "stamp_mismatch");
  assert.equal(ledger.get(c.id).state, "building");
  assert.equal(ledger.get(c.id).sha, f.branchSha);

  await ledger.revise(c.id, { title: "H3 runtime reconciliation SHA binding rebuilt" });
  await ledger.hold(c.id);
  await ledger.release(c.id, { state: "building" });
  const rebuilt = await ledger.markReady(c.id, {
    buildRevision: 2,
    currentStampCommit: f.masterSha,
    sha: f.masterSha,
  });
  assert.equal(rebuilt.ready, true);
  assert.equal(ledger.get(c.id).sha, f.masterSha);
});

test("s1 R2 M1 regression (idea-3109): preview stamp_mismatch in reconcileCommitments clears sha so restored pin can markReady at same revision", async (t) => {
  const f = makeRepoFixture(t);
  const { reconcileCommitments } = await import("../server/commitments.mjs");
  const failedSha = commit(f.repo, "failed.txt", "bad", "failed refresh sha");

  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "Preview mismatch clears failed SHA",
    sourceMsgId: "msg-s1-r2-m1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: failedSha,
    sha: failedSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  // Preview pin was restored to f.branchSha before rollback; restart reconciliation sees preview stamp mismatch.
  await reconcileCommitments(
    { teamId: "vibesquad", laneId: "mod" },
    {
      rootDir: f.home,
      currentStampCommit: f.masterSha,
      getPreviewStampCommit: () => f.branchSha,
    },
  );
  const demoted = ledger.get(c.id);
  assert.equal(demoted.state, "building");
  assert.equal(demoted.sha, undefined);

  // A build matching the restored pin must be able to markReady at the same revision (1).
  const recovered = await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });
  assert.equal(recovered.ready, true);
  assert.equal(ledger.get(c.id).state, "ready_to_try");
  assert.equal(ledger.get(c.id).sha, f.branchSha);
});

test("s1 H1 regression (idea-3109): reconcileRestartWithCommitments reports stamp_mismatch and retains sha on runtime mismatch", async (t) => {
  const f = makeRepoFixture(t);
  const { reconcileRestartWithCommitments } = await import("../server/restart-coord.mjs");
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "s1 H1 restart-coord stamp mismatch",
    sourceMsgId: "msg-s1-h1",
    sourceIndex: 0,
  });
  await ledger.transition(c.id, "building");
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
  });

  // Restart expected f.masterSha, but runtime stamp is still f.branchSha -> stampMismatch = true.
  const res = await reconcileRestartWithCommitments(
    { team: "vibesquad", lane: "mod", tip: f.masterSha },
    { homeDir: f.home, stamp: { commit: f.branchSha } },
  );
  assert.equal(res.stampMismatch, true);
  assert.equal(res.demoted.length, 1);
  assert.equal(res.demoted[0].reason, "stamp_mismatch");

  const demoted = ledger.get(c.id);
  assert.equal(demoted.state, "building");
  assert.equal(demoted.sha, f.branchSha);

  // Later markReady with a different SHA at the same revision must be rejected.
  const wrongSha = await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.masterSha,
    sha: f.masterSha,
  });
  assert.equal(wrongSha.ready, false);
  assert.equal(wrongSha.reason, "stamp_mismatch");
  assert.equal(ledger.get(c.id).state, "building");
  assert.equal(ledger.get(c.id).sha, f.branchSha);
});

test("H2 regression (rn-d90e8f1ff564): Use for me waits for refresh teardown and cannot pin the outgoing version", async (t) => {
  const f = makeRepoFixture(t);
  const { startPreview } = await import("../server/branch-preview.mjs");
  const { pinJudgingSession } = await import("../server/playable-versions.mjs");
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });

  const initial = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  const baseline = await registerVersion(
    { project: "vibesquad", commit: f.masterSha, kind: "ref", branch: "master", label: "baseline" },
    { homeDir: f.home },
  );
  await pinJudgingSession("vibesquad", baseline.versionId, { homeDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "H2 outgoing version refresh race",
    sourceMsgId: "msg-h2-d90e-refresh",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const newSha = commit(f.repo, "fixed.txt", "ok", "refresh during Try");
  let notifyBuildStarted;
  const buildStarted = new Promise((resolve) => { notifyBuildStarted = resolve; });
  let releaseBuild;
  const buildGate = new Promise((resolve) => { releaseBuild = resolve; });
  const refresh = startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    refresh: true,
    root: f.scratch,
    home: f.home,
    build: async (cwd, ctx) => {
      if (ctx.sha === newSha) {
        notifyBuildStarted();
        await buildGate;
      }
      await f.fakeBuild(cwd);
    },
    registerOpts: { homeDir: f.home },
  });
  await buildStarted;

  const pendingUse = useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    versionId: initial.versionId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  releaseBuild();
  await refresh;

  await assert.rejects(
    () => pendingUse,
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, baseline.versionId);
});


test("M1 regression (r16): outgoing version is pruned before scratch removal and POST /versions/session/pin takes preview lock", async (t) => {
  const f = makeRepoFixture(t);
  const { startPreview } = await import("../server/branch-preview.mjs");
  const { getJudgingSession, getVersion } = await import("../server/playable-versions.mjs");

  const initial = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  commit(f.repo, "fixed.txt", "ok", "m1 refresh");

  const api = createVibesquadMiddleware(f.base, {
    homeDir: f.home,
    repoRoot: f.repo,
    scratchRoot: f.scratch,
    previewBuild: f.fakeBuild,
    backend: { listAgents: async () => [] },
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  const ownerHeaders = { "x-vibesquad-token": getLocalToken(), "content-type": "application/json" };

  let markInBuild;
  const inBuild = new Promise((resolve) => { markInBuild = resolve; });
  let releaseBuild;
  const buildGate = new Promise((resolve) => { releaseBuild = resolve; });
  let outgoingStatusDuringBuild = null;

  const refresh = startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    refresh: true,
    root: f.scratch,
    home: f.home,
    registerOpts: { homeDir: f.home },
    build: async (cwd) => {
      outgoingStatusDuringBuild = getVersion("vibesquad", initial.versionId, { homeDir: f.home })?.status;
      markInBuild();
      await buildGate;
      await f.fakeBuild(cwd);
    },
  });

  await inBuild;
  assert.equal(outgoingStatusDuringBuild, "pruned");

  let pinSettled = false;
  const pinResPromise = fetch(`http://127.0.0.1:${port}/__vibesquad/versions/session/pin`, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ project: "vibesquad", versionId: initial.versionId }),
  }).then(async (res) => {
    pinSettled = true;
    return { status: res.status, body: await res.json() };
  });

  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(pinSettled, false);
  releaseBuild();
  const refreshed = await refresh;
  const pinRes = await pinResPromise;

  assert.equal(pinRes.status, 409);
  assert.equal(pinRes.body.code, "VERSION_NOT_READY");
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, null);
  assert.notEqual(refreshed.versionId, initial.versionId);
});

test("s2 H1 regression (idea-3109): useCommitmentForMe re-locks when commitment previewRef changes while waiting", async (t) => {
  const f = makeRepoFixture(t);
  git(f.repo, "checkout", "-q", "-b", "feat/k5-try-2");
  const branch2Sha = commit(f.repo, "b2.txt", "branch2", "branch 2 commit");
  git(f.repo, "checkout", "-q", "feat/k5-try");

  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "s2 H1 ref-switch during lock wait",
    sourceMsgId: "msg-s2-h1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  // Hold preview lock on feat/k5-try AND feat/k5-try-2 simultaneously.
  let markInBuild1, releaseBuild1;
  const inBuild1 = new Promise((r) => { markInBuild1 = r; });
  const gate1 = new Promise((r) => { releaseBuild1 = r; });
  const p1 = startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    registerOpts: { homeDir: f.home },
    build: async (cwd) => { markInBuild1(); await gate1; await f.fakeBuild(cwd); },
  });

  let markInBuild2, releaseBuild2;
  const inBuild2 = new Promise((r) => { markInBuild2 = r; });
  const gate2 = new Promise((r) => { releaseBuild2 = r; });
  const p2 = startPreview({
    project: "vibesquad",
    ref: "feat/k5-try-2",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    registerOpts: { homeDir: f.home },
    build: async (cwd) => { markInBuild2(); await gate2; await f.fakeBuild(cwd); },
  });

  await Promise.all([inBuild1, inBuild2]);

  // Start Try while feat/k5-try is locked; track whether startPreviewFn ran before gate2 opened.
  let enteredWithRef2WhileLocked = false;
  let gate2Released = false;
  const tryPromise = useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    startPreviewFn: async (args) => {
      if (args.ref === "feat/k5-try-2" && !gate2Released) {
        enteredWithRef2WhileLocked = true;
      }
      return startPreview({ ...args, build: f.fakeBuild });
    },
  });

  // Give Try time to block on feat/k5-try's lock.
  await new Promise((r) => setTimeout(r, 40));

  // Revise commitment to feat/k5-try-2 and mark ready while Try is waiting on feat/k5-try.
  await ledger.revise(c.id, { previewRef: "feat/k5-try-2" });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try-2" });
  await ledger.markReady(c.id, {
    buildRevision: 2,
    currentStampCommit: branch2Sha,
    sha: branch2Sha,
    previewRef: "feat/k5-try-2",
    buildSource: "preview",
  });

  // Release feat/k5-try while feat/k5-try-2 is still locked.
  releaseBuild1();
  await p1;
  await new Promise((r) => setTimeout(r, 60));

  // Try must NOT have entered startPreviewFn for feat/k5-try-2 while p2 still holds its lock.
  assert.equal(enteredWithRef2WhileLocked, false);

  gate2Released = true;
  releaseBuild2();
  await p2;
  const tried = await tryPromise;
  assert.equal(tried.ok, true);
  assert.equal(tried.commitment.previewRef, "feat/k5-try-2");
});

test("s2 H2 regression (idea-3109): stop -> advance branch -> refresh prunes outgoing version from persistent pin", async (t) => {
  const f = makeRepoFixture(t);
  const initial = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  await stopPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });

  // Advance branch and refresh after stop removed the running state record.
  commit(f.repo, "c.txt", "3", "advance after stop");
  const refreshed = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    refresh: true,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });

  assert.notEqual(refreshed.versionId, initial.versionId);
  assert.equal(getVersion("vibesquad", initial.versionId, { homeDir: f.home }).status, "pruned");
  await assert.rejects(
    () => pinJudgingSession("vibesquad", initial.versionId, { homeDir: f.home }),
    (err) => err?.code === "VERSION_NOT_READY",
  );
});

test("s2 M1 regression (idea-3109): refresh pruning the currently pinned version does not leave a pruned undo target for Flip back", async (t) => {
  const f = makeRepoFixture(t);
  const initial = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  await pinJudgingSession("vibesquad", initial.versionId, { homeDir: f.home });
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, initial.versionId);

  const nextSha = commit(f.repo, "c.txt", "3", "advance while pinned");
  const refreshed = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    refresh: true,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });

  // Outgoing version was pruned.
  assert.equal(getVersion("vibesquad", initial.versionId, { homeDir: f.home }).status, "pruned");

  // Next Try + Flip back must capture only a ready undo target and succeed cleanly (no VERSION_NOT_READY).
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "s2 M1 Try after refresh pruned pinned version",
    sourceMsgId: "msg-s2-m1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: nextSha,
    sha: nextSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  const tried = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  assert.equal(tried.versionId, refreshed.versionId);
  assert.notEqual(tried.previousPinnedVersionId, initial.versionId);

  const flipped = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: tried.previousPinnedVersionId,
    expectedVersionId: tried.versionId,
    expectedTryOpId: tried.tryOpId,
    expectedPreviewId: tried.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(flipped.pinRestored, true);
  assert.equal(flipped.restoredVersionId, null);
});

test("s2 R2 H1 regression (idea-3109): Try uses checked snapshot for preview selection and rejects mid-lock ref swap at pin time", async (t) => {
  const f = makeRepoFixture(t);
  git(f.repo, "checkout", "-q", "-b", "feat/k5-b");
  const branchBSha = commit(f.repo, "b2.txt", "branch-b", "branch b");
  git(f.repo, "checkout", "-q", "feat/k5-try");

  const previewA = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  const previewB = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-b",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  t.after(() => stopPreview({ project: "vibesquad", ref: "feat/k5-try", repoRoot: f.repo, root: f.scratch, home: f.home }));
  t.after(() => stopPreview({ project: "vibesquad", ref: "feat/k5-b", repoRoot: f.repo, root: f.scratch, home: f.home }));

  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "Ref swap between lock check and selection",
    sourceMsgId: "msg-s2-r2-h1",
    sourceIndex: 0,
    previewRef: "feat/k5-try",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-try" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: f.branchSha,
    sha: f.branchSha,
    previewRef: "feat/k5-try",
    buildSource: "preview",
  });

  // Simulate a concurrent revision changing previewRef A -> B right after the lock-time check
  // and before _useCommitmentForMe runs.
  const ledgerFile = commitmentLedgerPath({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  let teamIdReads = 0;
  const opts = {
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  };
  Object.defineProperty(opts, "teamId", {
    enumerable: true,
    get() {
      teamIdReads += 1;
      // 1: project fallback, 2: outer requireReadyCommitment, 3: inner requireReadyCommitment under ref A lock,
      // 4: _useCommitmentForMe destructuring (between lock check and preview selection).
      if (teamIdReads === 4) {
        const doc = JSON.parse(readFileSync(ledgerFile, "utf8"));
        const rec = doc.commitments.find((x) => x.id === c.id);
        rec.revision = 2;
        rec.buildRevision = 2;
        rec.previewRef = "feat/k5-b";
        rec.sha = branchBSha;
        writeFileSync(ledgerFile, JSON.stringify(doc, null, 2));
      }
      return "vibesquad";
    },
  });

  await assert.rejects(
    () => useCommitmentForMe(opts),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.REVISION_MISMATCH,
  );
  assert.notEqual(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, previewB.versionId);
  assert.notEqual(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, previewA.versionId);
});

test("s2 R2 M1 regression (idea-3109): Flip back unpins when caller saved previousVersionId was pruned after Try", async (t) => {
  const f = makeRepoFixture(t);
  git(f.repo, "checkout", "-q", "-b", "feat/k5-b");
  const branchBSha = commit(f.repo, "b3.txt", "branch-b", "branch b");
  git(f.repo, "checkout", "-q", "feat/k5-try");

  const previewA = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  const previewB = await startPreview({
    project: "vibesquad",
    ref: "feat/k5-b",
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });
  t.after(() => stopPreview({ project: "vibesquad", ref: "feat/k5-try", repoRoot: f.repo, root: f.scratch, home: f.home }));
  t.after(() => stopPreview({ project: "vibesquad", ref: "feat/k5-b", repoRoot: f.repo, root: f.scratch, home: f.home }));

  // Pin previewA as ordinary pin before Try on previewB.
  await pinJudgingSession("vibesquad", previewA.versionId, { homeDir: f.home });

  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: f.home });
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "Undo target pruned after Try",
    sourceMsgId: "msg-s2-r2-m1",
    sourceIndex: 0,
    previewRef: "feat/k5-b",
  });
  await ledger.transition(c.id, "building", { previewRef: "feat/k5-b" });
  await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: branchBSha,
    sha: branchBSha,
    previewRef: "feat/k5-b",
    buildSource: "preview",
  });

  const tried = await useCommitmentForMe({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
  });
  assert.equal(tried.versionId, previewB.versionId);
  assert.equal(tried.previousPinnedVersionId, previewA.versionId);

  // Refresh previewA on a new commit -> prunes previewA.versionId.
  commit(f.repo, "a2.txt", "next", "advance previewA");
  await startPreview({
    project: "vibesquad",
    ref: "feat/k5-try",
    repoRoot: f.repo,
    refresh: true,
    root: f.scratch,
    home: f.home,
    build: f.fakeBuild,
    registerOpts: { homeDir: f.home },
  });

  // Flip back passing the caller's saved (now pruned) previousPinnedVersionId must unpin cleanly instead of failing VERSION_NOT_READY.
  const flipped = await flipBackCommitment({
    teamId: "vibesquad",
    laneId: "mod",
    commitmentId: c.id,
    previousVersionId: tried.previousPinnedVersionId,
    expectedVersionId: tried.versionId,
    expectedTryOpId: tried.tryOpId,
    expectedPreviewId: tried.previewId,
    repoRoot: f.repo,
    root: f.scratch,
    home: f.home,
  });
  assert.equal(flipped.pinRestored, true);
  assert.equal(flipped.restoredVersionId, null);
  assert.equal(getJudgingSession("vibesquad", { homeDir: f.home }).pinnedVersionId, null);
});
