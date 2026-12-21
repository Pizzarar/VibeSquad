import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ALLOWED_TRANSITIONS,
  openCommitmentLedger,
  reconcileCommitments,
} from "../server/commitments.mjs";
import { readReplyReceipt, withReplyLane } from "../server/owner-replies.mjs";
import { reconcileRestartWithCommitments } from "../server/restart-request.mjs";
import {
  CHIPS_MAX_CHARS,
  CHIPS_MAX_COMMITMENTS,
  buildContextChips,
  withSavedReply,
} from "../server/context-chips.mjs";
import { laneChipsContext } from "../server/lead-handoff.mjs";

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
  assert.equal(blockedOldStamp.reason, "stale_revision");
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
