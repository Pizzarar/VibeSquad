import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ALLOWED_TRANSITIONS,
  COMMITMENT_ERROR_CODES,
  CommitmentError,
  commitmentLedgerPath,
  openCommitmentLedger,
  readLedger,
  reconcileCommitments,
} from "../server/commitments.mjs";
import { readReplyReceipt, withReplyLane } from "../server/owner-replies.mjs";
import {
  createRestartRequest,
  createRestartRequestLoop,
  readRestartRequest,
  reconcileRestartWithCommitments,
} from "../server/restart-request.mjs";
import {
  CHIPS_MAX_CHARS,
  CHIPS_MAX_COMMITMENTS,
  buildContextChips,
  withSavedReply,
} from "../server/context-chips.mjs";
import { createLeadHandoffCoordinator, laneChipsContext } from "../server/lead-handoff.mjs";
import { reconcilePilotCommitments, restartRuntime } from "../scripts/restart-runtime.mjs";
import { deferralChain } from "../server/restart-coord.mjs";

function makeFixture(teamId = "vibesquad", laneId = "mod") {
  const rootDir = mkdtempSync(join(tmpdir(), "commitments-k3-"));
  const scope = { teamId, laneId };
  const opts = { rootDir };
  const ledger = openCommitmentLedger(scope, opts);
  return { rootDir, scope, opts, ledger };
}

test("K1 M1 (idea-3087): reviseCommitment clears sha, markReady checks buildRevision, and building -> building re-stamps", async () => {
  assert.equal(ALLOWED_TRANSITIONS.building.includes("building"), true);

  const { ledger } = makeFixture();
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "Fix reorder",
    sourceMsgId: "msg-m1-k3",
    sourceIndex: 0,
  });

  // Start build for revision 1 with sha A
  const b1 = await ledger.transition(c.id, "building", { sha: "aaaaaaa1111111" });
  assert.equal(b1.commitment.revision, 1);
  assert.equal(b1.commitment.buildRevision, 1);
  assert.equal(b1.commitment.sha, "aaaaaaa1111111");

  // Owner revises scope -> revision 2, buildRevision stays 1, sha is cleared
  const r2 = await ledger.revise(c.id, { title: "Fix reorder + focus ring" });
  assert.equal(r2.commitment.revision, 2);
  assert.equal(r2.commitment.buildRevision, 1);
  assert.equal(r2.commitment.state, "building");
  assert.equal(r2.commitment.sha, undefined);

  // Build stamp from revision 1 cannot mark revision 2 ready (even if caller passes buildRevision: 2 and sha)
  const blockedOldStamp = await ledger.markReady(c.id, {
    buildRevision: 2,
    sha: "aaaaaaa1111111",
    currentStampCommit: "aaaaaaa1111111",
  });
  assert.equal(blockedOldStamp.ready, false);
  assert.equal(blockedOldStamp.reason, "stale_build_revision");
  assert.equal(ledger.get(c.id).state, "building");

  // Restart build via building -> building transition without hold/release
  const b2 = await ledger.transition(c.id, "building", { sha: "bbbbbbb2222222" });
  assert.equal(b2.commitment.state, "building");
  assert.equal(b2.commitment.revision, 2);
  assert.equal(b2.commitment.buildRevision, 2);
  assert.equal(b2.commitment.sha, "bbbbbbb2222222");

  // Now markReady succeeds for revision 2 with matching stamp
  const ready2 = await ledger.markReady(c.id, {
    buildRevision: 2,
    currentStampCommit: "bbbbbbb2222222",
  });
  assert.equal(ready2.ready, true);
  assert.equal(ready2.commitment.state, "ready_to_try");
  assert.equal(ready2.commitment.sha, "bbbbbbb2222222");

  // setCommitment revising a ready_to_try commitment demotes to building and clears sha
  const r3 = await ledger.set(c.id, { title: "Fix reorder + focus ring + aria" });
  assert.equal(r3.commitment.state, "building");
  assert.equal(r3.commitment.revision, 3);
  assert.equal(r3.commitment.buildRevision, 2);
  assert.equal(r3.commitment.sha, undefined);

  // setCommitment supports building -> building restart transition as well
  const b3 = await ledger.set(c.id, { state: "building", sha: "ccccccc3333333" });
  assert.equal(b3.commitment.state, "building");
  assert.equal(b3.commitment.revision, 3);
  assert.equal(b3.commitment.buildRevision, 3);
  assert.equal(b3.commitment.sha, "ccccccc3333333");

  const ready3 = await ledger.markReady(c.id, {
    buildRevision: 3,
    currentStampCommit: "ccccccc3333333",
  });
  assert.equal(ready3.ready, true);
  assert.equal(ready3.commitment.state, "ready_to_try");
});

test("K3 recovery reconciliation with W1 owner-replies receipts: draft untouched, sourceMsgId deduped, holds carried, ready_to_try guarded", async () => {
  const { rootDir, scope, opts, ledger } = makeFixture();
  mkdirSync(join(rootDir, "owner-replies"), { recursive: true });

  // Simulate an accepted W1 owner message via owner-replies.mjs
  const lead = { id: "rn-lead-1", labels: { team: "vibesquad", lane: "mod", role: "lead" } };
  await withReplyLane({ ...scope, baseHome: rootDir }, async (lane) => {
    const res = await lane.deliver({
      agent: lead,
      kind: "chat",
      chips: "# Context chips (mod)",
      text: "Fix reorder and pause the theme work",
      send: async () => ({ delivered: true }),
    });
    assert.equal(res.ok, true);
  });

  const w1Receipt = readReplyReceipt({ ...scope, baseHome: rootDir });
  assert.ok(w1Receipt?.reply?.sourceMsgId);
  const acceptedMsgId = w1Receipt.reply.sourceMsgId;

  // Record commitments for that accepted message:
  // 1) cReady: ready_to_try at sha aaaaaaa1111111
  const { commitment: cReady } = await ledger.add({
    kind: "bug",
    title: "Fix reorder",
    sourceMsgId: acceptedMsgId,
    sourceIndex: 0,
  });
  await ledger.transition(cReady.id, "building", { sha: "aaaaaaa1111111" });
  await ledger.markReady(cReady.id, {
    buildRevision: 1,
    currentStampCommit: "aaaaaaa1111111",
  });

  // 2) cHeld: held across restart
  const { commitment: cHeld } = await ledger.add({
    kind: "work",
    title: "Theme overhaul",
    sourceMsgId: acceptedMsgId,
    sourceIndex: 1,
  });
  await ledger.transition(cHeld.id, "building", { sha: "aaaaaaa1111111" });
  await ledger.hold(cHeld.id, {
    waitReason: "waiting on palette decision",
    waitNext: "resume after owner pick",
  });

  // 3) cBuilding: still building (build not finished)
  const { commitment: cBuilding } = await ledger.add({
    kind: "idea",
    title: "Timeline beside Build",
    sourceMsgId: "msg-earlier",
    sourceIndex: 0,
  });
  await ledger.transition(cBuilding.id, "building", { sha: "aaaaaaa1111111" });

  // Reconcile on restart with MATCHING runtime stamp, an unsent draft, and a replayed accepted message
  const draft = { text: "Unsent draft typing in composer...", attachments: [] };
  const recMatch = await reconcileCommitments(scope, {
    ...opts,
    currentStampCommit: "aaaaaaa1111111",
    draft,
    replayedItems: [
      { kind: "bug", title: "Fix reorder (replayed)", sourceMsgId: acceptedMsgId, sourceIndex: 0 },
      { kind: "bug", title: "Duplicate under different index", sourceMsgId: acceptedMsgId, sourceIndex: 99 },
    ],
  });

  // Unsent draft stayed completely untouched and created no commitment
  assert.equal(recMatch.draftUntouched, true);
  assert.deepEqual(recMatch.draft, draft);
  assert.equal(recMatch.added.length, 0);
  // Accepted message deduped by sourceMsgId — replayed message never created a second commitment
  assert.ok(recMatch.dedupedSourceMsgIds.includes(acceptedMsgId));
  assert.equal(ledger.list({ sourceMsgId: acceptedMsgId }).length, 2);
  // Held commitment remained held with metadata intact
  assert.equal(recMatch.held.length, 1);
  assert.equal(recMatch.held[0].id, cHeld.id);
  assert.equal(ledger.get(cHeld.id).state, "held");
  assert.equal(ledger.get(cHeld.id).waitReason, "waiting on palette decision");
  // ready_to_try stayed ready_to_try because build finished, revision is current, and stamp matched
  assert.equal(recMatch.ready.length, 1);
  assert.equal(recMatch.ready[0].id, cReady.id);
  assert.equal(recMatch.demoted.length, 0);
  assert.equal(ledger.get(cReady.id).state, "ready_to_try");
  // building commitment stayed building (never promoted)
  assert.equal(ledger.get(cBuilding.id).state, "building");

  // Reconcile via restart-coord/restart-request when runtime stamp CHANGED after restart
  const recMismatch = await reconcileRestartWithCommitments(
    { team: "vibesquad", lane: "mod", tip: "ddddddd4444444" },
    {
      homeDir: rootDir,
      stamp: { commit: "ddddddd4444444" },
      draft: "still typing...",
    },
  );
  assert.equal(recMismatch.ok, false);
  assert.equal(recMismatch.stampMismatch, false);
  assert.equal(recMismatch.demoted.length, 1);
  assert.equal(recMismatch.demoted[0].id, cReady.id);
  assert.equal(recMismatch.demoted[0].reason, "stamp_mismatch");
  assert.equal(ledger.get(cReady.id).state, "building");
  // Held commitment still remains held even after mismatched restart
  assert.equal(ledger.get(cHeld.id).state, "held");
  assert.equal(recMismatch.draft, "still typing...");
});

test("K3 recovery reconciliation: unsettled W1 pending delivery does not create commitments, and missing stamp demotes ready_to_try", async () => {
  const { rootDir, scope, opts, ledger } = makeFixture();
  const replyDir = join(rootDir, "owner-replies");
  mkdirSync(replyDir, { recursive: true });

  // Write a W1 store with an unsettled pending reply (crash before runner acceptance) and no accepted reply
  writeFileSync(
    join(replyDir, "vibesquad.mod.json"),
    JSON.stringify({
      gen: "11111111-2222-3333-4444-555555555555",
      seq: 1,
      targets: [],
      pending: {
        id: "rn-lead-1",
        nonce: "nonce-1",
        offset: 0,
        target: { id: "rn-lead-1", ack: 1 },
        reply: { seq: 1, agentId: "rn-lead-1", text: "Unsettled pending text" },
      },
    }),
    "utf8",
  );

  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "Ship feature",
    sourceMsgId: "msg-prev",
    sourceIndex: 0,
  });
  await ledger.transition(c.id, "building", { sha: "1234567abcdef" });
  await ledger.markReady(c.id, { buildRevision: 1, currentStampCommit: "1234567abcdef" });

  // Reconcile with missing runtime stamp (null) -> fails closed and demotes ready_to_try -> building
  const rec = await ledger.reconcile({ currentStampCommit: null });
  assert.equal(rec.receipt.hasPending, true);
  assert.equal(rec.receipt.reply, null);
  assert.equal(rec.unrecordedSourceMsgIds.length, 0);
  assert.equal(rec.added.length, 0);
  assert.equal(rec.demoted.length, 1);
  assert.equal(rec.demoted[0].reason, "missing_stamp");
  assert.equal(ledger.get(c.id).state, "building");
});

test("B7 capped context: buildContextChips and laneChipsContext include open commitments within CHIPS_MAX_CHARS", async () => {
  const { rootDir, scope, ledger } = makeFixture();

  const { commitment: c1 } = await ledger.add({
    kind: "bug",
    title: "Fix reorder",
    sourceMsgId: "msg-b7",
    sourceIndex: 0,
    workId: "wrk_1",
  });
  await ledger.transition(c1.id, "building", { sha: "abc1234567890" });

  const { commitment: c2 } = await ledger.add({
    kind: "work",
    title: "Pause theme",
    sourceMsgId: "msg-b7",
    sourceIndex: 1,
  });
  await ledger.hold(c2.id, { waitReason: "owner review" });

  const { commitment: c3 } = await ledger.add({
    kind: "idea",
    title: "Adopted idea (terminal)",
    sourceMsgId: "msg-b7",
    sourceIndex: 2,
  });
  await ledger.transition(c3.id, "building", { sha: "abc1234567890" });
  await ledger.markReady(c3.id, { buildRevision: 1, currentStampCommit: "abc1234567890" });
  await ledger.adopt(c3.id);

  // laneChipsContext reads open commitments from disk and omits terminal ones
  const chips = laneChipsContext({
    teamId: scope.teamId,
    laneId: scope.laneId,
    baseHome: rootDir,
  });
  assert.match(chips, /## Open commitments/);
  assert.match(chips, new RegExp(c1.id));
  assert.match(chips, /\[bug\/building\] r1\/b1 Fix reorder work=wrk_1 sha=abc12345678…/);
  assert.match(chips, new RegExp(c2.id));
  assert.match(chips, /\[work\/held\] r1 Pause theme wait=owner review/);
  assert.doesNotMatch(chips, new RegExp(c3.id));
  assert.ok(chips.length <= CHIPS_MAX_CHARS);

  // Deterministic regardless of input order
  const all = ledger.list();
  const a = buildContextChips({ laneId: "mod", commitments: all });
  const b = buildContextChips({ laneId: "mod", commitments: [...all].reverse() });
  assert.equal(a, b);

  // Cap at CHIPS_MAX_COMMITMENTS + "…and N more" and hard-cap total at CHIPS_MAX_CHARS
  const manyCommitments = Array.from({ length: 30 }, (_, i) => ({
    id: `cmt_test_${String(i).padStart(6, "0")}`,
    kind: "work",
    state: "building",
    revision: 1,
    buildRevision: 1,
    title: "Long commitment title " + "x".repeat(100),
    workId: `wrk_${i}`,
    sha: "deadbeef1234",
  }));
  const capped = buildContextChips({
    laneId: "mod",
    commitments: manyCommitments,
    logEntries: Array.from({ length: 50 }, (_, i) => ({
      ts: `2026-12-21T00:${String(i % 60).padStart(2, "0")}:00Z`,
      type: "decision",
      text: "log ".repeat(60) + i,
    })),
    decisions: Array.from({ length: 20 }, (_, i) => ({ id: `ny-${i}`, ask: "q".repeat(200) })),
  });
  assert.ok(capped.length <= CHIPS_MAX_CHARS);
  assert.match(capped, /## Open commitments/);
  assert.match(capped, new RegExp(`…and ${30 - CHIPS_MAX_COMMITMENTS} more`));

  // withSavedReply also keeps the block within CHIPS_MAX_CHARS
  const withReply = withSavedReply(capped, { text: "Owner follow-up ".repeat(100) });
  assert.ok(withReply.length <= CHIPS_MAX_CHARS);
});

test("H2 regression: reviseCommitment and revision-bumping setCommitment reject re-supplied sha", async () => {
  const { ledger } = makeFixture();
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "Fix reorder",
    sourceMsgId: "msg-h2",
    sourceIndex: 0,
  });
  await ledger.transition(c.id, "building", { sha: "aaaaaaa1111111" });
  await ledger.markReady(c.id, { buildRevision: 1, currentStampCommit: "aaaaaaa1111111" });

  // Cannot re-supply old sha in reviseCommitment
  await assert.rejects(
    () => ledger.revise(c.id, { title: "Fix reorder v2", sha: "aaaaaaa1111111" }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  assert.equal(ledger.get(c.id).revision, 1);

  // Cannot re-supply old sha in setCommitment when revision bumps (with or without state: building)
  await assert.rejects(
    () => ledger.set(c.id, { title: "Fix reorder v2", sha: "aaaaaaa1111111" }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  await assert.rejects(
    () => ledger.set(c.id, { title: "Fix reorder v2", state: "building", sha: "aaaaaaa1111111" }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  assert.equal(ledger.get(c.id).revision, 1);

  // Clean revision clears sha and demotes ready_to_try -> building; old sha cannot pass markReady
  const revised = await ledger.revise(c.id, { title: "Fix reorder v2" });
  assert.equal(revised.commitment.revision, 2);
  assert.equal(revised.commitment.state, "building");
  assert.equal(revised.commitment.sha, undefined);
  const blocked = await ledger.markReady(c.id, {
    buildRevision: 2,
    currentStampCommit: "aaaaaaa1111111",
  });
  assert.equal(blocked.ready, false);
  assert.equal(blocked.reason, "stale_build_revision");
});

test("M1 regression: reconcileCommitments ignores replayedItems from an unsettled W1 pending reply", async () => {
  const { rootDir, scope, ledger } = makeFixture();
  const replyDir = join(rootDir, "owner-replies");
  mkdirSync(replyDir, { recursive: true });
  const gen = "11111111-2222-3333-4444-555555555555";
  writeFileSync(
    join(replyDir, "vibesquad.mod.json"),
    JSON.stringify({
      gen,
      seq: 1,
      targets: [],
      pending: {
        id: "rn-lead-1",
        nonce: "nonce-pending",
        offset: 0,
        target: { id: "rn-lead-1", ack: 1 },
        reply: { seq: 1, agentId: "rn-lead-1", text: "Unsettled pending text" },
      },
    }),
    "utf8",
  );

  const pendingSourceMsgId = `${gen}:1`;
  const rec = await reconcileCommitments(scope, {
    rootDir,
    currentStampCommit: "aaaaaaa1111111",
    replayedItems: [
      { kind: "bug", title: "Should NOT be created", sourceMsgId: pendingSourceMsgId, sourceIndex: 0 },
      { kind: "work", title: "Accepted item", sourceMsgId: "msg-accepted-other", sourceIndex: 0 },
    ],
  });
  assert.equal(rec.added.length, 1);
  assert.equal(rec.added[0].sourceMsgId, "msg-accepted-other");
  assert.equal(ledger.list({ sourceMsgId: pendingSourceMsgId }).length, 0);
});

test("M2 regression: reconcileCommitments demotes persisted ready_to_try rows with missing sha or mismatched buildRevision", async () => {
  const { rootDir, scope, ledger } = makeFixture();
  const file = commitmentLedgerPath(scope, { rootDir });
  mkdirSync(join(rootDir, "commitments"), { recursive: true });
  const nowIso = "2026-12-21T01:00:00.000Z";
  writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 1,
      teamId: scope.teamId,
      laneId: scope.laneId,
      updatedAt: nowIso,
      commitments: [
        {
          id: "cmt_m2a_000001",
          kind: "bug",
          title: "Missing sha ready_to_try",
          state: "ready_to_try",
          revision: 1,
          buildRevision: 1,
          sourceMsgId: "msg-m2-1",
          sourceIndex: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          id: "cmt_m2b_000002",
          kind: "work",
          title: "Stale buildRevision ready_to_try",
          state: "ready_to_try",
          revision: 2,
          buildRevision: 1,
          sha: "aaaaaaa1111111",
          sourceMsgId: "msg-m2-2",
          sourceIndex: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
    }),
    "utf8",
  );

  // Normal readLedger still fails closed on invalid ready_to_try rows
  assert.throws(
    () => readLedger(scope, { rootDir }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.CORRUPT,
  );

  // reconcileCommitments recovers both rows by demoting them to building
  const rec = await reconcileCommitments(scope, {
    rootDir,
    currentStampCommit: "aaaaaaa1111111",
  });
  assert.equal(rec.demoted.length, 2);
  assert.deepEqual(
    rec.demoted.map((d) => [d.id, d.reason]),
    [
      ["cmt_m2a_000001", "build_incomplete"],
      ["cmt_m2b_000002", "stale_revision"],
    ],
  );
  assert.equal(ledger.get("cmt_m2a_000001").state, "building");
  assert.equal(ledger.get("cmt_m2b_000002").state, "building");
});

test("M3 regression: reconcileRestartWithCommitments compares string stamp against expectedTip", async () => {
  const { rootDir, ledger } = makeFixture();
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "Ready item",
    sourceMsgId: "msg-m3",
    sourceIndex: 0,
  });
  await ledger.transition(c.id, "building", { sha: "aaaaaaa1111111" });
  await ledger.markReady(c.id, { buildRevision: 1, currentStampCommit: "aaaaaaa1111111" });

  // String stamp matching expectedTip keeps ready_to_try
  const okRes = await reconcileRestartWithCommitments(
    { team: "vibesquad", lane: "mod", expectedTip: "aaaaaaa1111111" },
    { homeDir: rootDir, stamp: "aaaaaaa1111111" },
  );
  assert.equal(okRes.stampMismatch, false);
  assert.equal(okRes.ok, true);
  assert.equal(ledger.get(c.id).state, "ready_to_try");

  // String stamp NOT matching expectedTip sets stampMismatch=true and demotes ready_to_try
  const badRes = await reconcileRestartWithCommitments(
    { team: "vibesquad", lane: "mod", expectedTip: "ddddddd4444444" },
    { homeDir: rootDir, stamp: "aaaaaaa1111111" },
  );
  assert.equal(badRes.stampMismatch, true);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.demoted.length, 1);
  assert.equal(ledger.get(c.id).state, "building");
});

test("M4 regression: withSavedReply sheds log/decisions before commitments and preserves open/held commitments", () => {
  const commitments = [
    {
      id: "cmt_m4_000001",
      kind: "work",
      state: "held",
      revision: 1,
      buildRevision: 0,
      title: "Held palette decision",
      waitReason: "owner pick",
    },
    {
      id: "cmt_m4_000002",
      kind: "bug",
      state: "building",
      revision: 1,
      buildRevision: 1,
      title: "Active reorder fix",
      sha: "abc123456789",
    },
  ];
  const logEntries = Array.from({ length: 20 }, (_, i) => ({
    ts: `2026-12-21T00:${String(i).padStart(2, "0")}:00Z`,
    type: "decision",
    text: "Older log detail ".repeat(12) + i,
  }));
  const decisions = Array.from({ length: 12 }, (_, i) => ({
    id: `ny-${i}`,
    ask: "Inherited question ".repeat(10) + i,
  }));

  const chips = buildContextChips({ laneId: "mod", commitments, logEntries, decisions });
  assert.ok(chips.length <= CHIPS_MAX_CHARS);
  assert.match(chips, /cmt_m4_000001/);
  assert.match(chips, /cmt_m4_000002/);

  const withReply = withSavedReply(chips, { text: "Owner follow-up message ".repeat(60) });
  assert.ok(withReply.length <= CHIPS_MAX_CHARS);
  assert.match(withReply, /## Latest owner reply/);
  assert.match(withReply, /## Open commitments/);
  assert.match(withReply, /cmt_m4_000001/, "held commitment preserved under saved reply trimming");
  assert.match(withReply, /cmt_m4_000002/, "open commitment preserved under saved reply trimming");
});

test("H1 integration (restart-request): restart completion reconciles commitments before reporting restart-done", async () => {
  const home = mkdtempSync(join(tmpdir(), "commitments-h1-restart-"));
  const scope = { teamId: "vibesquad", laneId: "mod" };
  const ledger = openCommitmentLedger(scope, { rootDir: home });

  const { commitment: cReady } = await ledger.add({
    kind: "bug",
    title: "Old-stamp ready item",
    sourceMsgId: "msg-h1-restart",
    sourceIndex: 0,
  });
  await ledger.transition(cReady.id, "building", { sha: "aaaaaaa1111111" });
  await ledger.markReady(cReady.id, { buildRevision: 1, currentStampCommit: "aaaaaaa1111111" });

  const { commitment: cHeld } = await ledger.add({
    kind: "work",
    title: "Held across restart",
    sourceMsgId: "msg-h1-restart",
    sourceIndex: 1,
  });
  await ledger.hold(cHeld.id, { waitReason: "owner review" });

  const T0 = Date.parse("2026-12-21T02:00:00.000Z");
  let now = T0;
  let currentStamp = { commit: "aaaaaaa1111111" };
  const TEAMS = [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "mod", name: "Mod" }] }];
  const LEAD = {
    id: "rn-mod-1",
    status: "idle",
    title: "★ MOD ord1",
    labels: { team: "vibesquad", lane: "mod", role: "lead", ord: "1" },
  };
  let stateAtDoneReport = null;
  const calls = [];

  createRestartRequest(home, {
    tip: "ddddddd4444444",
    requestedBy: "owner",
    team: "vibesquad",
    lane: "mod",
    needs: "server-restart",
    urgent: true,
    now: T0,
    stamp: currentStamp,
  });

  const loop = createRestartRequestLoop({
    home,
    teams: () => TEAMS,
    now: () => now,
    listAgents: async () => [LEAD],
    heldList: async () => ({ ids: [], work: {} }),
    runVs: async (args) => {
      calls.push(args);
      if (args.some((a) => typeof a === "string" && a.includes("restart-done"))) {
        stateAtDoneReport = ledger.get(cReady.id).state;
      }
      return { ok: true };
    },
    sync: async () => ({ ok: true, commit: "ddddddd4444444", built: false }),
    fire: async () => ({ ok: true }),
    stampOf: () => currentStamp,
  });

  // Tick 1: auto-drain -> ready -> firing
  await loop.tick();
  assert.equal(readRestartRequest(home).state, "firing");

  // Simulate restart completion with NEW runtime stamp ddddddd4444444
  now = T0 + 30_000;
  currentStamp = { commit: "ddddddd4444444" };
  writeFileSync(
    join(home, "restart-20261221-020030.json"),
    JSON.stringify({
      ok: true,
      startedAt: new Date(T0 + 5_000).toISOString(),
      finishedAt: new Date(now).toISOString(),
    }),
    "utf8",
  );

  // Tick 2: firing -> done; commitments reconciled BEFORE restart-done is reported
  await loop.tick();
  assert.equal(readRestartRequest(home).state, "done");
  assert.equal(stateAtDoneReport, "building", "stale ready_to_try must be demoted before restart-done is reported");
  assert.equal(ledger.get(cReady.id).state, "building");
  assert.equal(ledger.get(cHeld.id).state, "held");
});

test("H1 integration (lead-handoff): handoff reconciles commitments before laneChipsContext builds successor chips", async () => {
  const dir = mkdtempSync(join(tmpdir(), "commitments-h1-handoff-"));
  const vsHome = join(dir, ".vibesquad");
  mkdirSync(vsHome, { recursive: true });
  writeFileSync(
    join(dir, "teams.json"),
    JSON.stringify({
      teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "mod", name: "Mod", controller: "one-chat" }], paths: ["VibeSquad"] }],
    }),
    "utf8",
  );
  const profilesPath = join(vsHome, "profiles.json");
  writeFileSync(
    profilesPath,
    JSON.stringify({
      profiles: [{ name: "Lead", provider: "claude", model: "claude-opus-5-5" }],
    }),
    "utf8",
  );

  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir: vsHome });
  const { commitment: cReady } = await ledger.add({
    kind: "bug",
    title: "Stale ready item",
    sourceMsgId: "msg-h1-handoff",
    sourceIndex: 0,
  });
  await ledger.transition(cReady.id, "building", { sha: "aaaaaaa1111111" });
  await ledger.markReady(cReady.id, { buildRevision: 1, currentStampCommit: "aaaaaaa1111111" });

  const { commitment: cHeld } = await ledger.add({
    kind: "work",
    title: "Held across handoff",
    sourceMsgId: "msg-h1-handoff",
    sourceIndex: 1,
  });
  await ledger.hold(cHeld.id, { waitReason: "waiting on owner" });

  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = vsHome;
  try {
    const agents = new Map();
    const createdAgents = [];
    const lead = {
      id: "lead-h1",
      title: "★ MOD ord1",
      provider: "claude",
      model: "claude-opus-5-5",
      cwd: dir,
      status: "running",
      createdAt: "2026-12-21T01:00:00.000Z",
      labels: { "vs.compact-outcome": "failed", team: "vibesquad", lane: "mod", role: "lead", ord: "1", profile: "Lead" },
    };
    agents.set(lead.id, lead);
    const coordinator = createLeadHandoffCoordinator({
      rootDir: dir,
      baseHome: vsHome,
      profilesPath,
      stampOf: () => ({ commit: "ddddddd4444444" }),
      listAgents: async () => [...agents.values()],
      getAgent: async (id) => agents.get(id) ?? null,
      setLabels: async (id, labels) => {
        const c = agents.get(id);
        if (c) c.labels = { ...c.labels, ...labels };
      },
      sendMessage: async () => {},
      createAgent: async (payload) => {
        const created = {
          id: `spawned-${createdAgents.length + 1}`,
          title: payload.title,
          provider: payload.config.provider,
          model: payload.config.model,
          cwd: payload.cwd,
          status: "idle",
          labels: { ...payload.labels },
          prompt: payload.prompt,
        };
        createdAgents.push(created);
        agents.set(created.id, created);
        return created;
      },
      deleteHeartbeat: async () => {},
      appendLog: () => {},
    });

    const res = await coordinator.evaluateLead(lead, { usedTokens: 255_000 });
    assert.equal(res.triggered, true);
    assert.equal(createdAgents.length, 1);

    // Ledger demoted stale ready_to_try -> building BEFORE laneChipsContext built the successor prompt
    assert.equal(ledger.get(cReady.id).state, "building");
    assert.equal(ledger.get(cHeld.id).state, "held");
    assert.match(createdAgents[0].prompt, new RegExp(`${cReady.id} \\[bug/building\\]`));
    assert.doesNotMatch(createdAgents[0].prompt, new RegExp(`${cReady.id} \\[bug/ready_to_try\\]`));
    assert.match(createdAgents[0].prompt, new RegExp(`${cHeld.id} \\[work/held\\]`));
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
  }
});

test("H2 regression (rn-9d36cd7141d8): demoted stale_revision clears sha so markReady cannot reuse old sha", async () => {
  const { rootDir, scope, ledger } = makeFixture();
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "Stale revision item",
    sourceMsgId: "msg-h2-stale",
    sourceIndex: 0,
  });
  await ledger.transition(c.id, "building", { sha: "aaaaaaa1111111" });
  await ledger.markReady(c.id, { buildRevision: 1, currentStampCommit: "aaaaaaa1111111" });

  // Persist stale_revision state (revision: 2, buildRevision: 1, sha: rev1Sha)
  const file = commitmentLedgerPath(scope, { rootDir });
  const doc = JSON.parse(readFileSync(file, "utf8"));
  doc.commitments[0].revision = 2;
  writeFileSync(file, JSON.stringify(doc, null, 2), "utf8");

  const rec = await reconcileCommitments(scope, {
    rootDir,
    currentStampCommit: "aaaaaaa1111111",
  });
  assert.equal(rec.demoted.length, 1);
  assert.equal(rec.demoted[0].reason, "stale_revision");
  const demoted = ledger.get(c.id);
  assert.equal(demoted.state, "building");
  assert.equal(demoted.sha, undefined, "stale_revision demotion must clear stored sha");

  // Re-marking ready on revision 2 with rev 1's stamp without supplying a new sha must fail
  await ledger.transition(c.id, "building");
  const blocked = await ledger.markReady(c.id, {
    buildRevision: 2,
    currentStampCommit: "aaaaaaa1111111",
  });
  assert.equal(blocked.ready, false);
  assert.equal(blocked.reason, "stamp_mismatch");

  // Supplying a new sha matching the stamp succeeds
  const ok = await ledger.markReady(c.id, {
    buildRevision: 2,
    sha: "aaaaaaa1111111",
    currentStampCommit: "aaaaaaa1111111",
  });
  assert.equal(ok.ready, true);
});

test("M1 regression (rn-9d36cd7141d8): unsettled W1 pending reply does not create commitments even if also in acceptedMessages", async () => {
  const { rootDir, scope, ledger } = makeFixture();
  const replyDir = join(rootDir, "owner-replies");
  mkdirSync(replyDir, { recursive: true });
  const gen = "22222222-3333-4444-5555-666666666666";
  writeFileSync(
    join(replyDir, "vibesquad.mod.json"),
    JSON.stringify({
      gen,
      seq: 1,
      targets: [],
      pending: {
        id: "rn-lead-1",
        nonce: "nonce-pending-2",
        offset: 0,
        target: { id: "rn-lead-1", ack: 1 },
        reply: { seq: 1, agentId: "rn-lead-1", text: "Unsettled pending text" },
      },
    }),
    "utf8",
  );

  const pendingSourceMsgId = `${gen}:1`;
  const rec = await reconcileCommitments(scope, {
    rootDir,
    currentStampCommit: "aaaaaaa1111111",
    acceptedMessages: [pendingSourceMsgId],
    replayedItems: [
      { kind: "bug", title: "Should NOT be created", sourceMsgId: pendingSourceMsgId, sourceIndex: 0 },
    ],
  });
  assert.equal(rec.added.length, 0);
  assert.equal(ledger.list({ sourceMsgId: pendingSourceMsgId }).length, 0);
});

test("M2 regression (rn-9d36cd7141d8): reconcileCommitments demotes persisted rows with buildRevision > revision cleanly", async () => {
  const { rootDir, scope, ledger } = makeFixture();
  const file = commitmentLedgerPath(scope, { rootDir });
  mkdirSync(join(rootDir, "commitments", "vibesquad"), { recursive: true });
  const nowIso = "2026-12-21T02:00:00.000Z";
  writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 1,
      teamId: "vibesquad",
      laneId: "mod",
      updatedAt: nowIso,
      commitments: [
        {
          id: "cmt_m2gt_000001",
          kind: "bug",
          title: "Corrupt buildRevision > revision",
          state: "ready_to_try",
          revision: 1,
          buildRevision: 2,
          sha: "aaaaaaa1111111",
          sourceMsgId: "msg-m2-gt",
          sourceIndex: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
    }),
    "utf8",
  );

  assert.throws(
    () => readLedger(scope, { rootDir }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.CORRUPT,
  );

  const rec = await reconcileCommitments(scope, {
    rootDir,
    currentStampCommit: "aaaaaaa1111111",
  });
  assert.equal(rec.demoted.length, 1);
  assert.equal(rec.demoted[0].reason, "stale_revision");
  const recovered = ledger.get("cmt_m2gt_000001");
  assert.equal(recovered.state, "building");
  assert.equal(recovered.buildRevision, 0);
  assert.equal(recovered.sha, undefined);
});

test("M3 regression (rn-9d36cd7141d8): withSavedReply drops active work before held commitments", () => {
  const commitments = [
    {
      id: "cmt_m3_held_1",
      kind: "work",
      state: "held",
      revision: 1,
      buildRevision: 0,
      title: "Held commitment must survive over active work",
      waitReason: "owner pick",
    },
  ];
  const work = Array.from({ length: 8 }, (_, i) => ({
    workId: `work-m3-${i}`,
    promiseRef: `p-${i}`,
    nextAction: "Trim active work before held commitments ".repeat(6),
  }));
  const chips = buildContextChips({ laneId: "mod", commitments, work });
  assert.match(chips, /cmt_m3_held_1/);
  const withReply = withSavedReply(chips, { text: "Owner reply ".repeat(160) });
  assert.ok(withReply.length <= CHIPS_MAX_CHARS);
  assert.match(withReply, /cmt_m3_held_1/, "held commitment must not be dropped before active work");
});

test("H1 regression (rn-9d36cd7141d8): reconcilePilotCommitments demotes stale ready_to_try before reprimePilotLeads", async () => {
  const home = mkdtempSync(join(tmpdir(), "commitments-h1-runtime-"));
  const scope = { teamId: "vibesquad", laneId: "mod" };
  const ledger = openCommitmentLedger(scope, { rootDir: home });
  const { commitment: cReady } = await ledger.add({
    kind: "bug",
    title: "Stale before restart-runtime reprime",
    sourceMsgId: "msg-h1-rt",
    sourceIndex: 0,
  });
  await ledger.transition(cReady.id, "building", { sha: "aaaaaaa1111111" });
  await ledger.markReady(cReady.id, { buildRevision: 1, currentStampCommit: "aaaaaaa1111111" });

  const result = { steps: [], resumedAgents: [{ id: "lead-1", ok: true }], resumeFailed: [] };
  const step = (name, data) => result.steps.push({ name, data });
  const agents = [{ id: "lead-1", labels: { team: "vibesquad", lane: "mod", role: "lead" } }];
  await reconcilePilotCommitments(
    {},
    { now: () => Date.now(), stampOf: () => ({ commit: "ddddddd4444444" }) },
    result,
    step,
    agents,
    { baseHome: home },
  );
  assert.equal(ledger.get(cReady.id).state, "building");
  assert.equal(result.reconciledCommitments?.[0]?.demoted, 1);
});

test("H1 regression (rn-9d36cd7141d8): restart-request reconciles commitments BEFORE persisting notifiedAt", async () => {
  const home = mkdtempSync(join(tmpdir(), "commitments-h1-notified-"));
  const scope = { teamId: "vibesquad", laneId: "mod" };
  const ledger = openCommitmentLedger(scope, { rootDir: home });
  const { commitment: cReady } = await ledger.add({
    kind: "bug",
    title: "Old-stamp ready item",
    sourceMsgId: "msg-h1-notified",
    sourceIndex: 0,
  });
  await ledger.transition(cReady.id, "building", { sha: "aaaaaaa1111111" });
  await ledger.markReady(cReady.id, { buildRevision: 1, currentStampCommit: "aaaaaaa1111111" });

  const T0 = Date.parse("2026-12-21T02:00:00.000Z");
  let now = T0;
  let currentStamp = { commit: "aaaaaaa1111111" };
  const TEAMS = [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "mod", name: "Mod" }] }];
  const LEAD = { id: "rn-mod-1", status: "idle", title: "★ MOD ord1", labels: { team: "vibesquad", lane: "mod", role: "lead", ord: "1" } };

  createRestartRequest(home, {
    tip: "ddddddd4444444",
    requestedBy: "owner",
    team: "vibesquad",
    lane: "mod",
    needs: "server-restart",
    urgent: true,
    now: T0,
    stamp: currentStamp,
  });

  let stateWhenNotifiedAtWritten = null;
  const reqFile = join(home, "restart-request.json");
  const loop = createRestartRequestLoop({
    home,
    teams: () => TEAMS,
    now: () => ++now,
    listAgents: async () => [LEAD],
    heldList: async () => ({ ids: [], work: {} }),
    runVs: async (args) => {
      if (args.some((a) => typeof a === "string" && a.includes("restart-done"))) {
        const doc = JSON.parse(readFileSync(reqFile, "utf8"));
        assert.ok(doc.current?.notifiedAt, "notifiedAt should be persisted before sending restart-done");
        stateWhenNotifiedAtWritten = ledger.get(cReady.id).state;
      }
      return { ok: true };
    },
    sync: async () => ({ ok: true, commit: "ddddddd4444444", built: false }),
    fire: async () => ({ ok: true, out: "fired" }),
    stampOf: () => currentStamp,
  });

  await loop.tick();
  assert.equal(readRestartRequest(home).state, "firing");

  now = T0 + 30_000;
  currentStamp = { commit: "ddddddd4444444" };
  writeFileSync(
    join(home, "restart-2026-12-21T02-00-30-000Z.json"),
    JSON.stringify({ ok: true, startedAt: new Date(T0 + 5000).toISOString(), finishedAt: new Date(now).toISOString() }),
    "utf8",
  );

  await loop.tick();
  const finalReq = readRestartRequest(home);
  assert.equal(finalReq.state, "done");
  assert.equal(stateWhenNotifiedAtWritten, "building");
  assert.equal(ledger.get(cReady.id).state, "building");
  assert.ok(
    Date.parse(ledger.get(cReady.id).updatedAt) < Date.parse(finalReq.notifiedAt),
    "ledger reconciliation must complete strictly before notifiedAt is persisted",
  );
});

test("H1 regression (rn-783601dec52f): scripts/restart-runtime.mjs writes result file before reprimePilotLeads and doneBroadcast", () => {
  const src = readFileSync(new URL("../scripts/restart-runtime.mjs", import.meta.url), "utf8");
  const startIdx = src.indexOf("export async function restartRuntime(");
  assert.ok(startIdx !== -1, "restartRuntime function must exist");
  const body = src.slice(startIdx);
  const writeIdx = body.indexOf("writeResult(false)");
  const reprimeIdx = body.indexOf("await reprimePilotLeads(");
  const broadcastIdx = body.indexOf("await doneBroadcast(");
  assert.ok(writeIdx !== -1 && reprimeIdx !== -1 && broadcastIdx !== -1);
  assert.ok(writeIdx < reprimeIdx, "writeResult(false) must run before reprimePilotLeads");
  assert.ok(writeIdx < broadcastIdx, "writeResult(false) must run before doneBroadcast");
});

test("H1 regression (rn-783601dec52f): restart-request does NOT persist notifiedAt when commitment reconciliation throws, and retries on next tick", async () => {
  const home = mkdtempSync(join(tmpdir(), "commitments-h1-reconcile-throw-"));
  const scope = { teamId: "vibesquad", laneId: "mod" };
  const ledger = openCommitmentLedger(scope, { rootDir: home });
  const { commitment: cReady } = await ledger.add({
    kind: "bug",
    title: "Stale item across failed reconcile",
    sourceMsgId: "msg-h1-throw",
    sourceIndex: 0,
  });
  await ledger.transition(cReady.id, "building", { sha: "aaaaaaa1111111" });
  await ledger.markReady(cReady.id, { buildRevision: 1, currentStampCommit: "aaaaaaa1111111" });

  const T0 = Date.parse("2026-12-21T03:00:00.000Z");
  let now = T0;
  let currentStamp = { commit: "aaaaaaa1111111" };
  const TEAMS = [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "mod", name: "Mod" }] }];
  const LEAD = { id: "rn-mod-1", status: "idle", title: "★ MOD ord1", labels: { team: "vibesquad", lane: "mod", role: "lead", ord: "1" } };

  createRestartRequest(home, {
    tip: "ddddddd4444444",
    requestedBy: "owner",
    team: "vibesquad",
    lane: "mod",
    needs: "server-restart",
    urgent: true,
    now: T0,
    stamp: currentStamp,
  });

  let shouldThrow = true;
  let reconcileAttempts = 0;
  let doneLogs = 0;
  const loop = createRestartRequestLoop({
    home,
    teams: () => TEAMS,
    now: () => ++now,
    listAgents: async () => [LEAD],
    heldList: async () => ({ ids: [], work: {} }),
    runVs: async (args) => {
      if (args.some((a) => typeof a === "string" && a.includes("restart-done"))) doneLogs += 1;
      return { ok: true };
    },
    sync: async () => ({ ok: true, commit: "ddddddd4444444", built: false }),
    fire: async () => ({ ok: true, out: "fired" }),
    stampOf: () => currentStamp,
    reconcileCommitments: async (reqScope, opts) => {
      reconcileAttempts += 1;
      if (shouldThrow) throw new Error("transient ledger lock error");
      return reconcileRestartWithCommitments(reqScope, opts);
    },
  });

  await loop.tick();
  assert.equal(readRestartRequest(home).state, "firing");

  now = T0 + 30_000;
  currentStamp = { commit: "ddddddd4444444" };
  writeFileSync(
    join(home, "restart-2026-12-21T03-00-30-000Z.json"),
    JSON.stringify({ ok: true, startedAt: new Date(T0 + 5000).toISOString(), finishedAt: new Date(now).toISOString() }),
    "utf8",
  );

  // Tick 2: reconciliation throws -> notifiedAt must NOT be persisted, state stays firing, restart-done not sent
  const tick2 = await loop.tick();
  assert.equal(reconcileAttempts, 1);
  assert.equal(tick2.reconcileFailed, true);
  const midReq = readRestartRequest(home);
  assert.equal(midReq.state, "firing");
  assert.equal(midReq.notifiedAt, undefined);
  assert.equal(doneLogs, 0);
  assert.equal(ledger.get(cReady.id).state, "ready_to_try");

  // Tick 3: reconciliation succeeds -> retries, demotes stale commitment, transitions to done, persists notifiedAt
  shouldThrow = false;
  await loop.tick();
  assert.equal(reconcileAttempts, 2);
  const finalReq = readRestartRequest(home);
  assert.equal(finalReq.state, "done");
  assert.ok(finalReq.notifiedAt, "notifiedAt should be persisted once reconciliation succeeds");
  assert.equal(doneLogs, 1);
  assert.equal(ledger.get(cReady.id).state, "building");
});

test("M1 regression (rn-783601dec52f): reconcileCommitments repairs held row with buildRevision > revision so strict readLedger succeeds", async () => {
  const { rootDir, scope, opts, ledger } = makeFixture();
  const file = commitmentLedgerPath(scope, opts);
  const nowIso = new Date().toISOString();
  mkdirSync(join(rootDir, "commitments"), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 1,
      teamId: scope.teamId,
      laneId: scope.laneId,
      updatedAt: nowIso,
      commitments: [
        {
          id: "cmt_m1hd_000001",
          kind: "work",
          title: "Held row with excess buildRevision",
          state: "held",
          revision: 1,
          buildRevision: 3,
          sha: "aaaaaaa1111111",
          waitReason: "waiting on owner",
          sourceMsgId: "msg-m1-held",
          sourceIndex: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
    }),
    "utf8",
  );

  assert.throws(
    () => readLedger(scope, opts),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.CORRUPT,
  );

  const rec = await reconcileCommitments(scope, {
    ...opts,
    currentStampCommit: "aaaaaaa1111111",
  });
  assert.equal(rec.held.length, 1);
  assert.equal(rec.held[0].buildRevision, 0);
  assert.equal(rec.held[0].sha, undefined);

  // Subsequent strict readLedger() must succeed without throwing COMMITMENT_CORRUPT
  const strictDoc = readLedger(scope, opts);
  assert.equal(strictDoc.commitments.length, 1);
  assert.equal(strictDoc.commitments[0].state, "held");
  assert.equal(strictDoc.commitments[0].buildRevision, 0);
  assert.equal(strictDoc.commitments[0].sha, undefined);
  assert.equal(ledger.get("cmt_m1hd_000001").buildRevision, 0);
});

test("M2 regression (rn-783601dec52f): context-chips sorts held commitments ahead of building rows before applying 12-row cap", () => {
  const commitments = [
    ...Array.from({ length: CHIPS_MAX_COMMITMENTS }, (_, i) => ({
      id: `cmt_${String(i + 1).padStart(2, "0")}_build`,
      kind: "work",
      state: "building",
      revision: 1,
      buildRevision: 1,
      title: `Building item ${i + 1}`,
    })),
    {
      id: "cmt_99_held",
      kind: "work",
      state: "held",
      revision: 1,
      buildRevision: 0,
      title: "Held item that would sort last by ID",
      waitReason: "owner pick",
    },
  ];
  const chips = buildContextChips({ laneId: "mod", commitments });
  assert.match(chips, /cmt_99_held/, "held commitment must survive the 12-row cap");
  assert.match(chips, /…and 1 more/);
});

test("H1 regression (rn-f85cf0036248): reconcilePilotCommitments isolates per-lane errors and continues reconciling remaining lanes", async () => {
  const home = mkdtempSync(join(tmpdir(), "commitments-h1-isolate-"));
  mkdirSync(join(home, "commitments"), { recursive: true });
  // Malformed first ledger (vibesquad.alpha.json)
  writeFileSync(join(home, "commitments", "vibesquad.alpha.json"), "{not-valid-json", "utf8");

  // Healthy second ledger (vibesquad.mod.json)
  const scope = { teamId: "vibesquad", laneId: "mod" };
  const ledger = openCommitmentLedger(scope, { rootDir: home });
  const { commitment: cReady } = await ledger.add({
    kind: "bug",
    title: "Healthy lane item",
    sourceMsgId: "msg-h1-iso",
    sourceIndex: 0,
  });
  await ledger.transition(cReady.id, "building", { sha: "aaaaaaa1111111" });
  await ledger.markReady(cReady.id, { buildRevision: 1, currentStampCommit: "aaaaaaa1111111" });

  const result = { steps: [], resumedAgents: [], resumeFailed: [] };
  const step = (stepName, data) => result.steps.push({ step: stepName, data });
  await reconcilePilotCommitments(
    {},
    { now: () => Date.now(), stampOf: () => ({ commit: "ddddddd4444444" }) },
    result,
    step,
    [
      { id: "lead-alpha", labels: { team: "vibesquad", lane: "alpha", role: "lead" } },
      { id: "lead-mod", labels: { team: "vibesquad", lane: "mod", role: "lead" } },
    ],
    { baseHome: home },
  );

  assert.equal(ledger.get(cReady.id).state, "building", "healthy later lane must still reconcile");
  assert.deepEqual(result.reconciledCommitments, [{ teamId: "vibesquad", laneId: "mod", demoted: 1, added: 0 }]);
  assert.equal(result.reconcileCommitmentErrors?.length, 1);
  assert.equal(result.reconcileCommitmentErrors[0].teamId, "vibesquad");
  assert.equal(result.reconcileCommitmentErrors[0].laneId, "alpha");
  assert.ok(result.steps.some((s) => s.step === "reconcile commitment lane failed" && s.data?.laneId === "alpha"));
});

test("M1 regression (rn-f85cf0036248): reconcilePilotCommitments discovers commitments/<team>.<lane>.json with empty roster", async () => {
  const home = mkdtempSync(join(tmpdir(), "commitments-m1-discover-"));
  const scope = { teamId: "vibesquad", laneId: "mod" };
  const ledger = openCommitmentLedger(scope, { rootDir: home });
  const { commitment: cReady } = await ledger.add({
    kind: "work",
    title: "Discovered from commitments/<team>.<lane>.json",
    sourceMsgId: "msg-m1-disc",
    sourceIndex: 0,
  });
  await ledger.transition(cReady.id, "building", { sha: "aaaaaaa1111111" });
  await ledger.markReady(cReady.id, { buildRevision: 1, currentStampCommit: "aaaaaaa1111111" });
  // Non-ledger lock file in commitments/ should be ignored
  writeFileSync(join(home, "commitments", "vibesquad.mod.json.lock"), "", "utf8");

  const result = { steps: [], resumedAgents: [], resumeFailed: [] };
  const step = (stepName, data) => result.steps.push({ step: stepName, data });
  await reconcilePilotCommitments(
    {},
    { now: () => Date.now(), stampOf: () => ({ commit: "ddddddd4444444" }) },
    result,
    step,
    [],
    { baseHome: home },
  );

  assert.equal(ledger.get(cReady.id).state, "building");
  assert.deepEqual(result.reconciledCommitments, [{ teamId: "vibesquad", laneId: "mod", demoted: 1, added: 0 }]);
});

test("M2 regression (rn-f85cf0036248): restartRuntime gates reprimePilotLeads and doneBroadcast when writeResult(false) fails", async () => {
  const runCase = async (failResultWrite) => {
    const tmp = mkdtempSync(join(tmpdir(), "commitments-m2-writeresult-"));
    const home = join(tmp, "runner");
    const configDir = join(tmp, "config");
    const outDir = join(tmp, "out");
    const runtimeDir = join(tmp, "runtime");
    mkdirSync(home, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    mkdirSync(join(runtimeDir, "server"), { recursive: true });
    mkdirSync(join(runtimeDir, "scripts"), { recursive: true });
    writeFileSync(join(runtimeDir, "server", "serve.mjs"), "// stub\n", "utf8");
    writeFileSync(join(runtimeDir, "scripts", "runner.mjs"), "// stub\n", "utf8");

    let vsCalls = [];
    let nowMs = Date.parse("2026-12-21T03:30:00.000Z");
    const env = { ...process.env, VIBESQUAD_HOME: outDir, VIBESQUAD_RUNNER_HOME: home, VIBESQUAD_RUNTIME_DIR: runtimeDir };
    const opts = {
      home,
      runtimeDir,
      configDir,
      outDir,
      vsHome: outDir,
      port: 4180,
      wait: false,
      resume: true,
      resumeAllLost: true,
      force: false,
      bootTimeoutSec: 5,
      stopTimeoutSec: 1,
      resumeVerifySec: 1,
    };
    const deps = {
      now: () => ++nowMs,
      sleep: async (ms = 50) => { nowMs += ms; },
      pidAlive: (pid) => pid === 2001 || pid === 2002,
      procInfo: () => null,
      listenerPid: () => null,
      spawnDetached: () => {
        writeFileSync(join(home, "runner.json"), JSON.stringify({ port: 14180, pid: 2001, token: "tok-test" }), "utf8");
        writeFileSync(join(home, "token"), "tok-test", "utf8");
        return 2002;
      },
      httpCall: async (url) => {
        const u = new URL(url);
        if (u.pathname === "/health") return { status: 200, body: { ok: true, pid: 2001, hash: "new-hash", running: 0 } };
        if (u.pathname === "/api/health") return { status: 200, body: { ok: true } };
        if (u.pathname === "/agents") {
          return {
            status: 200,
            body: { agents: [{ id: "rn-lead-1", status: "idle", labels: { team: "vibesquad", lane: "mod", role: "lead", ord: "1" } }] },
          };
        }
        return { status: 404, body: {} };
      },
      coord: async () => ({
        deferralChain: () => ({ leads: [{ team: "vibesquad", lane: "mod", leadId: "rn-lead-1" }] }),
        doneText: () => "restart-done",
        DONE_TEXT: "restart-done",
      }),
      runVs: (args) => {
        vsCalls.push(args);
        return { ok: true };
      },
      writeFileSync: (file, data, enc) => {
        if (failResultWrite && String(file).includes("restart-")) {
          throw new Error("disk full");
        }
        return writeFileSync(file, data, enc);
      },
    };
    const result = await restartRuntime(opts, deps, env, () => {});
    return { result, vsCalls };
  };

  const failed = await runCase(true);
  assert.equal(failed.result.ok, false);
  assert.ok(failed.result.errors.some((e) => e.includes("write result")), "writeResult(false) failure must be recorded");
  assert.equal(failed.vsCalls.length, 0, "doneBroadcast must not send/log when writeResult(false) fails");
  assert.equal(failed.result.doneBroadcast, undefined);
  assert.equal(failed.result.reprimed, undefined);

  const succeeded = await runCase(false);
  assert.equal(succeeded.result.ok, true);
  assert.ok(succeeded.vsCalls.some((c) => c[0] === "send" && c[1] === "rn-lead-1"), "doneBroadcast should send when writeResult(false) succeeds");
});

test("H1 regression (rn-6b1323d277f2): restartRuntime captures pending deferrals via real deferralChain before writeResult(false) writes ok: true", async () => {
  const runCase = async (resume) => {
    const tmp = mkdtempSync(join(tmpdir(), "commitments-h1-real-deferral-"));
    const home = join(tmp, "runner");
    const configDir = join(tmp, "config");
    const outDir = join(tmp, "out");
    const runtimeDir = join(tmp, "runtime");
    mkdirSync(home, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    mkdirSync(join(runtimeDir, "server"), { recursive: true });
    mkdirSync(join(runtimeDir, "scripts"), { recursive: true });
    writeFileSync(join(runtimeDir, "server", "serve.mjs"), "// stub\n", "utf8");
    writeFileSync(join(runtimeDir, "scripts", "runner.mjs"), "// stub\n", "utf8");

    let nowMs = Date.parse("2026-12-21T03:30:00.000Z");
    const priorAt = new Date(nowMs - 5 * 60000).toISOString();
    writeFileSync(
      join(outDir, `restart-${priorAt.replace(/[:.]/g, "-")}.json`),
      JSON.stringify({
        startedAt: priorAt,
        finishedAt: priorAt,
        dryRun: false,
        ok: false,
        deferred: {
          held: 1,
          heldAgents: ["rn-a"],
          running: 0,
          leads: [{ team: "vibesquad", lane: "mod", leadId: "rn-lead-1", heldAgents: ["rn-a"] }],
          unresolved: [],
        },
      }),
      "utf8",
    );

    const vsCalls = [];
    let runnerAlive = true;
    let runnerPid = 1999;
    let runnerHash = "old-hash";
    writeFileSync(join(home, "runner.json"), JSON.stringify({ port: 14180, pid: runnerPid, token: "tok-test" }), "utf8");
    writeFileSync(join(home, "token"), "tok-test", "utf8");

    const env = { ...process.env, VIBESQUAD_HOME: outDir, VIBESQUAD_RUNNER_HOME: home, VIBESQUAD_RUNTIME_DIR: runtimeDir };
    const opts = {
      home,
      runtimeDir,
      configDir,
      outDir,
      vsHome: outDir,
      port: 4180,
      wait: false,
      resume,
      resumeAllLost: true,
      force: false,
      bootTimeoutSec: 5,
      stopTimeoutSec: 1,
      resumeVerifySec: 1,
    };
    const deps = {
      now: () => ++nowMs,
      sleep: async (ms = 50) => { nowMs += ms; },
      pidAlive: (pid) => (pid === runnerPid ? runnerAlive : pid === 2002),
      procInfo: (pid) => (pid === runnerPid && runnerAlive ? { pid, ppid: 1, cmd: "node runner/server.mjs" } : null),
      listenerPid: () => null,
      spawnDetached: () => {
        runnerPid = 2001;
        runnerHash = "new-hash";
        runnerAlive = true;
        writeFileSync(join(home, "runner.json"), JSON.stringify({ port: 14180, pid: runnerPid, token: "tok-test" }), "utf8");
        writeFileSync(join(home, "token"), "tok-test", "utf8");
        return 2002;
      },
      httpCall: async (url, reqOpts) => {
        const u = new URL(url);
        if (u.pathname === "/shutdown" && reqOpts?.method === "POST") {
          runnerAlive = false;
          return { status: 200, body: { ok: true } };
        }
        if (u.pathname === "/health") {
          return { status: 200, body: { ok: true, pid: runnerPid, hash: runnerHash, running: 0, held: 0, heldAgents: [], heldWork: {} } };
        }
        if (u.pathname === "/api/health") return { status: 200, body: { ok: true } };
        if (u.pathname === "/agents") {
          return {
            status: 200,
            body: { agents: [{ id: "rn-lead-1", status: "idle", labels: { team: "vibesquad", lane: "mod", role: "lead", ord: "1" } }] },
          };
        }
        return { status: 404, body: {} };
      },
      runVs: (args) => {
        vsCalls.push(args);
        return { ok: true };
      },
    };

    const result = await restartRuntime(opts, deps, env, () => {});
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.deepEqual(result.doneBroadcast?.leads, ["rn-lead-1"]);
    assert.ok(vsCalls.some((c) => c[0] === "log" && c[1] === "restart-feedback" && c[2] === "restart-done"));
    assert.ok(vsCalls.some((c) => c[0] === "send" && c[1] === "rn-lead-1" && String(c[2]).startsWith("restart-done:")));
    const persisted = JSON.parse(readFileSync(result.resultFile, "utf8"));
    assert.equal(persisted.ok, true);
    assert.equal(deferralChain(outDir, { now: nowMs }), null, "real deferralChain must stop at the newly persisted ok: true receipt");
  };

  await runCase(true);
  await runCase(false);
});

test("H1 drainGuard fail-closed: restartRuntime refuses when rn-a is still held or heldAgents is missing", async () => {
  const runRefusalCase = async (label, healthBody) => {
    const tmp = mkdtempSync(join(tmpdir(), `commitments-h1-drainguard-${label}-`));
    const home = join(tmp, "runner");
    const configDir = join(tmp, "config");
    const outDir = join(tmp, "out");
    const runtimeDir = join(tmp, "runtime");
    mkdirSync(home, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    mkdirSync(join(runtimeDir, "server"), { recursive: true });
    mkdirSync(join(runtimeDir, "scripts"), { recursive: true });
    writeFileSync(join(runtimeDir, "server", "serve.mjs"), "// stub\n", "utf8");
    writeFileSync(join(runtimeDir, "scripts", "runner.mjs"), "// stub\n", "utf8");
    writeFileSync(join(home, "runner.json"), JSON.stringify({ port: 14180, pid: 1999, token: "tok-test" }), "utf8");
    writeFileSync(join(home, "token"), "tok-test", "utf8");

    let nowMs = Date.parse("2026-12-21T03:30:00.000Z");
    const priorAt = new Date(nowMs - 5 * 60000).toISOString();
    writeFileSync(
      join(outDir, `restart-${priorAt.replace(/[:.]/g, "-")}.json`),
      JSON.stringify({
        startedAt: priorAt,
        finishedAt: priorAt,
        dryRun: false,
        ok: false,
        deferred: {
          held: 1,
          heldAgents: ["rn-a"],
          running: 0,
          leads: [{ team: "vibesquad", lane: "mod", leadId: "rn-lead-1", heldAgents: ["rn-a"] }],
          unresolved: [],
        },
      }),
      "utf8",
    );

    let shutdownCalls = 0;
    let spawnCalls = 0;
    let healthCalls = 0;
    const vsCalls = [];
    const env = { ...process.env, VIBESQUAD_HOME: outDir, VIBESQUAD_RUNNER_HOME: home, VIBESQUAD_RUNTIME_DIR: runtimeDir };
    const opts = {
      home,
      runtimeDir,
      configDir,
      outDir,
      vsHome: outDir,
      port: 4180,
      wait: false,
      resume: false,
      force: false,
      bootTimeoutSec: 5,
      stopTimeoutSec: 1,
      resumeVerifySec: 1,
    };
    const deps = {
      now: () => ++nowMs,
      sleep: async (ms = 50) => { nowMs += ms; },
      pidAlive: (pid) => pid === 1999,
      procInfo: (pid) => (pid === 1999 ? { pid, ppid: 1, cmd: "node runner/server.mjs" } : null),
      listenerPid: () => null,
      spawnDetached: () => { spawnCalls++; return 2002; },
      httpCall: async (url, reqOpts) => {
        const u = new URL(url);
        if (u.pathname === "/shutdown" || reqOpts?.method === "POST") {
          shutdownCalls++;
          return { status: 200, body: { ok: true } };
        }
        if (u.pathname === "/health") {
          healthCalls++;
          return { status: 200, body: healthBody };
        }
        if (u.pathname === "/agents") {
          return {
            status: 200,
            body: { agents: [{ id: "rn-lead-1", status: "idle", labels: { team: "vibesquad", lane: "mod", role: "lead", ord: "1" } }] },
          };
        }
        return { status: 404, body: {} };
      },
      coord: async () => {
        const c = await import("../server/restart-coord.mjs");
        return {
          ...c,
          drainGuard: (vsHome, guardOpts) => c.drainGuard(vsHome, {
            ...guardOpts,
            teams: [{ id: "vibesquad", lanes: [{ id: "mod" }] }],
          }),
        };
      },
      runVs: (args) => {
        vsCalls.push(args);
        return { ok: true };
      },
    };

    const result = await restartRuntime(opts, deps, env, () => {});
    assert.equal(result.ok, false, `${label}: restart must be refused`);
    assert.ok(healthCalls > 0, `${label}: /health must be probed`);
    assert.ok(result.drainGuardRefused, `${label}: result.drainGuardRefused must be set`);
    assert.equal(result.drainGuardRefused.skipped.length, 0, `${label}: live lead must not be skipped`);
    assert.equal(result.drainGuardRefused.cleared.length, 0, `${label}: held/unknown lead must not be cleared`);
    const pendingLead = result.drainGuardRefused.pending.find((l) => l.leadId === "rn-lead-1");
    assert.ok(pendingLead, `${label}: rn-lead-1 must be pending`);
    assert.equal(shutdownCalls, 0, `${label}: must not stop runner`);
    assert.equal(spawnCalls, 0, `${label}: must not spawn replacement`);
    assert.equal(vsCalls.length, 0, `${label}: must not broadcast restart-done`);
    return pendingLead;
  };

  const heldPending = await runRefusalCase("held", { ok: true, pid: 1999, hash: "old-hash", running: 0, held: 1, heldAgents: ["rn-a"], heldWork: { "rn-a": [{ pid: 999, cmd: "sleep 10" }] } });
  assert.deepEqual(heldPending.stillHeld, ["rn-a"], "held case must cite rn-a from /health heldAgents");
  const missingPending = await runRefusalCase("missing-heldAgents", { ok: true, pid: 1999, hash: "old-hash", running: 0 });
  assert.equal(missingPending.stillHeld, undefined, "missing-heldAgents case must fail closed without treating heldAgents as empty");
});
