import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  COMMITMENT_ERROR_CODES,
  COMMITMENT_ID_RE,
  COMMITMENT_KINDS,
  CommitmentError,
  addCommitment,
  adoptCommitment,
  commitmentLedgerPath,
  getCommitment,
  holdCommitment,
  listCommitments,
  markReady,
  openCommitmentLedger,
  readLedger,
  releaseCommitment,
  reviseCommitment,
  setCommitment,
  supersedeCommitment,
  transitionCommitment,
  writeLedgerAtomic,
} from "../server/commitments.mjs";

const execFileAsync = promisify(execFile);
const MODULE_URL = pathToFileURL(fileURLToPath(new URL("../server/commitments.mjs", import.meta.url))).href;

function makeFixture(teamId = "vibesquad", laneId = "mod") {
  const rootDir = mkdtempSync(join(tmpdir(), "commitments-"));
  const scope = { teamId, laneId };
  const opts = { rootDir };
  const ledger = openCommitmentLedger(scope, opts);
  return { rootDir, scope, opts, ledger, file: commitmentLedgerPath(scope, opts) };
}

test("record shape, id format, kinds, title bounds, and per-team/lane isolation", async () => {
  const { rootDir, ledger, file } = makeFixture("VibeSquad", "mod");
  assert.equal(existsSync(file), false);
  assert.deepEqual(ledger.read(), {
    schemaVersion: 1,
    teamId: "vibesquad",
    laneId: "mod",
    updatedAt: "",
    commitments: [],
  });

  // Mixed message split into 3 commitments (feedback, bug, idea) + work
  const created = [];
  for (const [idx, kind] of COMMITMENT_KINDS.entries()) {
    const res = await ledger.add({
      kind,
      title: `  Item ${idx} (${kind})  `,
      sourceMsgId: "msg-100",
      sourceIndex: idx,
      workId: `work-${idx}`,
      ref: `idea-${3077 + idx}`,
    });
    assert.equal(res.created, true);
    assert.match(res.commitment.id, COMMITMENT_ID_RE);
    assert.equal(res.commitment.kind, kind);
    assert.equal(res.commitment.title, `Item ${idx} (${kind})`);
    assert.equal(res.commitment.state, "noted");
    assert.equal(res.commitment.revision, 1);
    assert.equal(res.commitment.buildRevision, 0);
    assert.equal(res.commitment.sourceMsgId, "msg-100");
    assert.equal(res.commitment.sourceIndex, idx);
    assert.equal(res.commitment.workId, `work-${idx}`);
    assert.equal(res.commitment.ref, `idea-${3077 + idx}`);
    assert.equal(new Date(res.commitment.createdAt).toISOString(), res.commitment.createdAt);
    assert.equal(res.commitment.createdAt, res.commitment.updatedAt);
    created.push(res.commitment);
  }

  assert.equal(ledger.list().length, COMMITMENT_KINDS.length);
  assert.deepEqual(ledger.get(created[1].id), created[1]);

  // Isolated lane & team ledgers
  const otherLane = openCommitmentLedger({ teamId: "vibesquad", laneId: "desk" }, { rootDir });
  const otherTeam = openCommitmentLedger({ teamId: "otherteam", laneId: "mod" }, { rootDir });
  assert.deepEqual(otherLane.list(), []);
  assert.deepEqual(otherTeam.list(), []);

  // L2: rootDir/baseHome are only read from opts, never from scope
  const ignoredScopeRoot = join(rootDir, "ignored-scope-root");
  assert.equal(
    commitmentLedgerPath({ teamId: "vibesquad", laneId: "mod", rootDir: ignoredScopeRoot, baseHome: ignoredScopeRoot }, { rootDir }),
    file,
  );

  // Title > 120 chars rejected
  await assert.rejects(
    () => ledger.add({ kind: "idea", title: "x".repeat(121), sourceMsgId: "msg-101", sourceIndex: 0 }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID,
  );
  // Title === 120 chars accepted
  const maxTitle = await ledger.add({ kind: "idea", title: "x".repeat(120), sourceMsgId: "msg-101", sourceIndex: 0 });
  assert.equal(maxTitle.created, true);
  assert.equal(maxTitle.commitment.title.length, 120);

  // Invalid kind rejected
  await assert.rejects(
    () => ledger.add({ kind: "bogus", title: "Bad", sourceMsgId: "msg-102", sourceIndex: 0 }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID,
  );
});

test("idempotent replay keyed by sourceMsgId+sourceIndex returns same record", async () => {
  const { ledger } = makeFixture();
  const first = await ledger.add({
    kind: "bug",
    title: "Reorder didn't work",
    sourceMsgId: "msg-42",
    sourceIndex: 1,
  });
  assert.equal(first.created, true);

  // Advance state before replay
  await ledger.transition(first.commitment.id, "claimed");
  const replay = await ledger.add({
    kind: "bug",
    title: "Different title on replay",
    sourceMsgId: "msg-42",
    sourceIndex: 1,
  });
  assert.equal(replay.created, false);
  assert.equal(replay.commitment.id, first.commitment.id);
  assert.equal(replay.commitment.title, "Reorder didn't work");
  assert.equal(replay.commitment.state, "claimed");
  assert.equal(ledger.list().length, 1);

  // Different sourceIndex on same sourceMsgId creates a second commitment
  const second = await ledger.add({
    kind: "idea",
    title: "Timeline beside Build",
    sourceMsgId: "msg-42",
    sourceIndex: 2,
  });
  assert.equal(second.created, true);
  assert.notEqual(second.commitment.id, first.commitment.id);
  assert.equal(ledger.list().length, 2);
});

test("concurrent adds (in-process and cross-process) preserve all records and dedupe replays", async () => {
  const { scope, opts, ledger } = makeFixture();

  // 20 concurrent distinct adds
  const distinctResults = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      addCommitment(scope, {
        kind: COMMITMENT_KINDS[i % COMMITMENT_KINDS.length],
        title: `Concurrent item ${i}`,
        sourceMsgId: "msg-batch",
        sourceIndex: i,
      }, opts),
    ),
  );
  assert.equal(distinctResults.every((r) => r.created), true);
  const distinctIds = new Set(distinctResults.map((r) => r.commitment.id));
  assert.equal(distinctIds.size, 20);
  assert.equal(ledger.list().length, 20);

  // 10 concurrent identical adds -> exactly 1 created, 9 replays, same id
  const replayResults = await Promise.all(
    Array.from({ length: 10 }, () =>
      addCommitment(scope, {
        kind: "feedback",
        title: "Cramped layout",
        sourceMsgId: "msg-dup",
        sourceIndex: 0,
      }, opts),
    ),
  );
  assert.equal(replayResults.filter((r) => r.created).length, 1);
  assert.equal(replayResults.filter((r) => !r.created).length, 9);
  assert.equal(new Set(replayResults.map((r) => r.commitment.id)).size, 1);
  assert.equal(ledger.list().length, 21);

  // Cross-process concurrent adds via 4 child node processes
  const childScript = `
    import { addCommitment } from ${JSON.stringify(MODULE_URL)};
    const scope = JSON.parse(process.argv[1]);
    const opts = JSON.parse(process.argv[2]);
    const idx = Number(process.argv[3]);
    const res = await addCommitment(scope, {
      kind: "work",
      title: "Child process item " + idx,
      sourceMsgId: "msg-child",
      sourceIndex: idx,
    }, opts);
    process.stdout.write(JSON.stringify(res));
  `;
  const children = await Promise.all(
    [0, 1, 2, 3].map((idx) =>
      execFileAsync(process.execPath, [
        "--input-type=module",
        "-e",
        childScript,
        JSON.stringify(scope),
        JSON.stringify(opts),
        String(idx),
      ]),
    ),
  );
  const childIds = new Set(children.map((c) => JSON.parse(c.stdout).commitment.id));
  assert.equal(childIds.size, 4);
  assert.equal(ledger.list({ sourceMsgId: "msg-child" }).length, 4);
  assert.equal(ledger.list().length, 25);
});

test("crash between write and ack: reload recovers record and replay does not duplicate", async () => {
  const { scope, opts, file } = makeFixture();

  // Writer persists to disk, then "crashes" before returning/saving ack
  const persisted = await addCommitment(scope, {
    kind: "bug",
    title: "Crash-recovery item",
    sourceMsgId: "msg-crash-1",
    sourceIndex: 0,
  }, opts);
  assert.equal(existsSync(file), true);

  // Simulate an orphaned temp file left from an interrupted subsequent write
  writeFileSync(`${file}.99999.zzzz.tmp`, "{partial");

  // Fresh reload after restart (no shared in-memory state)
  const reloaded = readLedger(scope, opts);
  assert.equal(reloaded.commitments.length, 1);
  assert.deepEqual(reloaded.commitments[0], persisted.commitment);

  // Replay of the un-acked message returns the exact same record
  const freshHandle = openCommitmentLedger(scope, opts);
  const replayed = await freshHandle.add({
    kind: "bug",
    title: "Crash-recovery item",
    sourceMsgId: "msg-crash-1",
    sourceIndex: 0,
  });
  assert.equal(replayed.created, false);
  assert.deepEqual(replayed.commitment, persisted.commitment);
  assert.equal(freshHandle.list().length, 1);
});

test("state machine happy path, invalid transitions, and revision CAS", async () => {
  const { scope, opts, ledger } = makeFixture();
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "Build ledger",
    sourceMsgId: "msg-sm",
    sourceIndex: 0,
  });

  // Invalid direct transitions from noted
  for (const bad of ["ready_to_try", "adopted", "superseded"]) {
    await assert.rejects(
      () => transitionCommitment(scope, c.id, bad, {}, opts),
      (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
    );
  }
  await assert.rejects(
    () => markReady(scope, c.id, { buildRevision: 1, currentStampCommit: "abc1234" }, opts),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );

  // noted -> claimed -> building
  const claimed = await ledger.transition(c.id, "claimed", { workId: "u-1" });
  assert.equal(claimed.commitment.state, "claimed");
  assert.equal(claimed.commitment.workId, "u-1");

  await assert.rejects(
    () => ledger.transition(c.id, "adopted"),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );

  const building = await ledger.transition(c.id, "building", { sha: "abc1234567890def" });
  assert.equal(building.commitment.state, "building");
  assert.equal(building.commitment.buildRevision, 1);
  assert.equal(building.commitment.sha, "abc1234567890def");

  // CAS mismatch rejected
  await assert.rejects(
    () => ledger.revise(c.id, { title: "Updated", expectedRevision: 99 }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.REVISION_MISMATCH,
  );

  // markReady with short-prefix stamp matching full sha succeeds
  const ready = await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: "abc1234",
    previewRef: "preview/k1",
  });
  assert.equal(ready.ready, true);
  assert.equal(ready.commitment.state, "ready_to_try");
  assert.equal(ready.commitment.previewRef, "preview/k1");

  // ready_to_try -> adopted cannot mutate sha
  await assert.rejects(
    () => transitionCommitment(scope, c.id, "adopted", { sha: "deadbeef1234567" }, opts),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );

  // ready_to_try -> adopted (terminal)
  const adopted = await adoptCommitment(scope, c.id, opts);
  assert.equal(adopted.commitment.state, "adopted");

  // Adopted is immutable for every mutator
  await assert.rejects(
    () => ledger.transition(c.id, "building"),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.IMMUTABLE,
  );
  await assert.rejects(
    () => ledger.revise(c.id, { title: "Nope" }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.IMMUTABLE,
  );
  await assert.rejects(
    () => ledger.hold(c.id),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.IMMUTABLE,
  );
  await assert.rejects(
    () => ledger.markReady(c.id, { buildRevision: 1, currentStampCommit: "abc1234" }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.IMMUTABLE,
  );
});

test("stale ready refused: revision mismatch or stamp mismatch keeps state building", async () => {
  const { ledger } = makeFixture();
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "Fix reorder",
    sourceMsgId: "msg-stale",
    sourceIndex: 0,
  });

  await ledger.transition(c.id, "building", { sha: "1111111aaaaaaa" });

  // Owner revises scope mid-build -> revision bumps 1 -> 2, buildRevision stays 1, stale sha cleared
  const revised = await ledger.revise(c.id, { title: "Only fix Reorder" });
  assert.equal(revised.commitment.revision, 2);
  assert.equal(revised.commitment.buildRevision, 1);
  assert.equal(revised.commitment.state, "building");
  assert.equal(revised.commitment.sha, undefined);

  // Old build (rev 1) finishes -> refused as stale_revision, stays building
  const staleRev = await ledger.markReady(c.id, {
    buildRevision: 1,
    currentStampCommit: "1111111aaaaaaa",
  });
  assert.equal(staleRev.ready, false);
  assert.equal(staleRev.reason, "stale_revision");
  assert.equal(staleRev.commitment.state, "building");
  assert.equal(ledger.get(c.id).state, "building");

  // Attempting markReady with buildRevision=2 before a rebuild starts -> refused as stale_build_revision
  const preRebuild = await ledger.markReady(c.id, {
    buildRevision: 2,
    sha: "1111111aaaaaaa",
    currentStampCommit: "1111111aaaaaaa",
  });
  assert.equal(preRebuild.ready, false);
  assert.equal(preRebuild.reason, "stale_build_revision");
  assert.equal(preRebuild.commitment.state, "building");

  // Restart build for revision 2 via building -> building with fresh sha
  const rebuilt = await ledger.transition(c.id, "building", { sha: "2222222bbbbbbb" });
  assert.equal(rebuilt.commitment.buildRevision, 2);
  assert.equal(rebuilt.commitment.sha, "2222222bbbbbbb");

  // Current build (rev 2) finishes, but runtime stamp does not match -> refused, stays building
  const staleStamp = await ledger.markReady(c.id, {
    buildRevision: 2,
    currentStampCommit: "9999999fffffff",
  });
  assert.equal(staleStamp.ready, false);
  assert.equal(staleStamp.reason, "stamp_mismatch");
  assert.equal(staleStamp.commitment.state, "building");
  assert.equal(ledger.get(c.id).state, "building");

  // Missing stamp -> refused, stays building
  const missingStamp = await ledger.markReady(c.id, {
    buildRevision: 2,
    currentStampCommit: "",
  });
  assert.equal(missingStamp.ready, false);
  assert.equal(missingStamp.reason, "stamp_mismatch");
  assert.equal(ledger.get(c.id).state, "building");

  // Current build (rev 2) + matching stamp -> succeeds!
  const ok = await ledger.markReady(c.id, {
    buildRevision: 2,
    currentStampCommit: "2222222bbbbbbb",
  });
  assert.equal(ok.ready, true);
  assert.equal(ok.commitment.state, "ready_to_try");
  assert.equal(ok.commitment.buildRevision, 2);

  // Revising a ready_to_try commitment demotes it back to building so it's never stale ready
  const afterEdit = await ledger.revise(c.id, { title: "Fix reorder + keyboard nav" });
  assert.equal(afterEdit.commitment.revision, 3);
  assert.equal(afterEdit.commitment.state, "building");
});

test("supersede bumps revision, links supersededBy, and refuses late markReady", async () => {
  const { scope, opts, ledger } = makeFixture();
  const { commitment: oldC } = await ledger.add({
    kind: "idea",
    title: "Timeline beside Build",
    sourceMsgId: "msg-sup",
    sourceIndex: 0,
  });
  const { commitment: newC } = await ledger.add({
    kind: "bug",
    title: "Only fix Reorder",
    sourceMsgId: "msg-sup-2",
    sourceIndex: 0,
  });

  await ledger.transition(oldC.id, "building", { sha: "aaaaaaa1111111" });
  const sup = await supersedeCommitment(scope, oldC.id, newC.id, opts);
  assert.equal(sup.commitment.state, "superseded");
  assert.equal(sup.commitment.supersededBy, newC.id);
  assert.equal(sup.commitment.revision, 2);

  // Late markReady on superseded commitment is refused as immutable
  await assert.rejects(
    () => ledger.markReady(oldC.id, { buildRevision: 1, currentStampCommit: "aaaaaaa1111111" }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.IMMUTABLE,
  );
  await assert.rejects(
    () => ledger.markReady(oldC.id, { buildRevision: 2, currentStampCommit: "aaaaaaa1111111" }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.IMMUTABLE,
  );
  assert.equal(ledger.get(oldC.id).state, "superseded");

  // Cannot supersede self or with an already-superseded commitment
  await assert.rejects(
    () => ledger.supersede(newC.id, newC.id),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID,
  );
  await assert.rejects(
    () => ledger.supersede(newC.id, oldC.id),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
});

test("hold carried across reload and release restores prior state safely", async () => {
  const { scope, opts, ledger } = makeFixture();
  const { commitment: c } = await ledger.add({
    kind: "work",
    title: "Refactor tabs",
    sourceMsgId: "msg-hold",
    sourceIndex: 0,
  });
  await ledger.transition(c.id, "building", { sha: "beef123456" });

  const held = await holdCommitment(scope, c.id, {
    waitReason: "Owner paused for design review",
    waitNext: "Resume after go-signal",
  }, opts);
  assert.equal(held.commitment.state, "held");
  assert.equal(held.commitment.waitReason, "Owner paused for design review");

  // Reload from disk after restart: hold is carried
  const reloaded = getCommitment(scope, c.id, opts);
  assert.equal(reloaded.state, "held");
  assert.equal(reloaded.heldFrom, "building");
  assert.equal(reloaded.waitReason, "Owner paused for design review");
  assert.equal(reloaded.waitNext, "Resume after go-signal");

  // Cannot hold twice or markReady while held
  await assert.rejects(
    () => ledger.hold(c.id),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  await assert.rejects(
    () => ledger.markReady(c.id, { buildRevision: 1, currentStampCommit: "beef123456" }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );

  // Release restores building and clears heldFrom
  const released = await releaseCommitment(scope, c.id, { waitReason: null, waitNext: null }, opts);
  assert.equal(released.commitment.state, "building");
  assert.equal("heldFrom" in released.commitment, false);
  assert.equal("waitReason" in released.commitment, false);

  // Cannot release when not held
  await assert.rejects(
    () => ledger.release(c.id),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );

  // If held from ready_to_try and unchanged, release restores ready_to_try
  await ledger.markReady(c.id, { buildRevision: 1, currentStampCommit: "beef123456" });
  await ledger.hold(c.id);
  const restoredReady = await ledger.release(c.id);
  assert.equal(restoredReady.commitment.state, "ready_to_try");
  assert.equal(restoredReady.commitment.sha, "beef123456");

  // If held from ready_to_try and revised while held, explicit release({state:"ready_to_try"}) is refused
  // and default release downgrades to building
  await ledger.hold(c.id);
  await ledger.revise(c.id, { title: "Refactor tabs v2" });
  await assert.rejects(
    () => ledger.release(c.id, { state: "ready_to_try" }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  const releasedAfterEdit = await ledger.release(c.id);
  assert.equal(releasedAfterEdit.commitment.state, "building");
  assert.equal(releasedAfterEdit.commitment.revision, 2);
});

test("H1 regression: hold/release cannot bypass markReady stamp check or mutate sha", async () => {
  const { ledger } = makeFixture();

  // Bypass path 1: building (no sha) -> hold -> release({ state: "ready_to_try" }) must fail
  const { commitment: c1 } = await ledger.add({
    kind: "work",
    title: "No-sha bypass attempt",
    sourceMsgId: "msg-h1-1",
    sourceIndex: 0,
  });
  await ledger.transition(c1.id, "building");
  await ledger.hold(c1.id);
  await assert.rejects(
    () => ledger.release(c1.id, { state: "ready_to_try" }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  assert.equal(ledger.get(c1.id).state, "held");

  // Even when building already has a sha, building -> hold -> release({ state: "ready_to_try" }) must fail
  await ledger.release(c1.id);
  await ledger.transition(c1.id, "held");
  await ledger.release(c1.id, { state: "claimed" });
  await ledger.transition(c1.id, "building", { sha: "1234567abcdef" });
  await ledger.hold(c1.id);
  await assert.rejects(
    () => ledger.release(c1.id, { state: "ready_to_try" }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  assert.equal(ledger.get(c1.id).state, "held");

  // Bypass path 2: ready_to_try -> hold({ sha: "..." }) -> release() must not allow sha mutation
  const { commitment: c2 } = await ledger.add({
    kind: "bug",
    title: "Sha-swap bypass attempt",
    sourceMsgId: "msg-h1-2",
    sourceIndex: 0,
  });
  await ledger.transition(c2.id, "building", { sha: "aaaaaaa1111111" });
  await ledger.markReady(c2.id, { buildRevision: 1, currentStampCommit: "aaaaaaa1111111" });

  await assert.rejects(
    () => ledger.hold(c2.id, { sha: "bbbbbbb2222222" }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  await assert.rejects(
    () => ledger.hold(c2.id, { sha: null }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  assert.equal(ledger.get(c2.id).state, "ready_to_try");
  assert.equal(ledger.get(c2.id).sha, "aaaaaaa1111111");

  // Holding cleanly, then attempting to swap/clear sha on release must also fail
  await ledger.hold(c2.id);
  await assert.rejects(
    () => ledger.release(c2.id, { sha: "bbbbbbb2222222" }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  await assert.rejects(
    () => ledger.release(c2.id, { sha: null }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  const cleanRelease = await ledger.release(c2.id);
  assert.equal(cleanRelease.commitment.state, "ready_to_try");
  assert.equal(cleanRelease.commitment.sha, "aaaaaaa1111111");
});

test("list filters by state, kind, sourceMsgId, workId, open/terminal, and limit", async () => {
  const { scope, opts, ledger } = makeFixture();
  const a = (await ledger.add({ kind: "feedback", title: "A", sourceMsgId: "m1", sourceIndex: 0, workId: "w1" })).commitment;
  const b = (await ledger.add({ kind: "bug", title: "B", sourceMsgId: "m1", sourceIndex: 1, workId: "w2" })).commitment;
  const c = (await ledger.add({ kind: "idea", title: "C", sourceMsgId: "m2", sourceIndex: 0, workId: "w1" })).commitment;
  const d = (await ledger.add({ kind: "work", title: "D", sourceMsgId: "m2", sourceIndex: 1, workId: "w3" })).commitment;

  await ledger.transition(b.id, "building", { sha: "1234567" });
  await ledger.markReady(b.id, { buildRevision: 1, currentStampCommit: "1234567" });
  await ledger.adopt(b.id);
  await ledger.supersede(c.id, d.id);
  await ledger.hold(d.id);

  assert.deepEqual(listCommitments(scope, { state: "noted" }, opts).map((x) => x.id), [a.id]);
  assert.deepEqual(listCommitments(scope, { state: ["noted", "held"] }, opts).map((x) => x.id), [a.id, d.id]);
  assert.deepEqual(listCommitments(scope, { kind: "bug" }, opts).map((x) => x.id), [b.id]);
  assert.deepEqual(listCommitments(scope, { kind: ["feedback", "idea"] }, opts).map((x) => x.id), [a.id, c.id]);
  assert.deepEqual(listCommitments(scope, { sourceMsgId: "m1" }, opts).map((x) => x.id), [a.id, b.id]);
  assert.deepEqual(listCommitments(scope, { workId: "w1" }, opts).map((x) => x.id), [a.id, c.id]);
  assert.deepEqual(listCommitments(scope, { open: true }, opts).map((x) => x.id), [a.id, d.id]);
  assert.deepEqual(listCommitments(scope, { includeTerminal: false }, opts).map((x) => x.id), [a.id, d.id]);
  assert.deepEqual(listCommitments(scope, { open: false }, opts).map((x) => x.id), [b.id, c.id]);
  assert.equal(listCommitments(scope, { limit: 2 }, opts).length, 2);
});

test("corrupt ledger file fails closed on read and write without overwriting", async () => {
  const cases = [
    { name: "truncated json", raw: '{"schemaVersion":1,"commitments":[' },
    { name: "wrong schema version", raw: JSON.stringify({ schemaVersion: 99, teamId: "vibesquad", laneId: "mod", updatedAt: "", commitments: [] }) },
    { name: "mismatched laneId", raw: JSON.stringify({ schemaVersion: 1, teamId: "vibesquad", laneId: "other", updatedAt: "", commitments: [] }) },
    {
      name: "stale ready_to_try invariant violation",
      raw: JSON.stringify({
        schemaVersion: 1,
        teamId: "vibesquad",
        laneId: "mod",
        updatedAt: "2026-12-21T00:00:00.000Z",
        commitments: [{
          id: "cmt_abc123_123456",
          kind: "bug",
          title: "Stale",
          state: "ready_to_try",
          revision: 2,
          buildRevision: 1,
          sourceMsgId: "m1",
          sourceIndex: 0,
          createdAt: "2026-12-21T00:00:00.000Z",
          updatedAt: "2026-12-21T00:00:00.000Z",
        }],
      }),
    },
    {
      name: "ready_to_try without sha invariant violation",
      raw: JSON.stringify({
        schemaVersion: 1,
        teamId: "vibesquad",
        laneId: "mod",
        updatedAt: "2026-12-21T00:00:00.000Z",
        commitments: [{
          id: "cmt_abc123_123456",
          kind: "bug",
          title: "Missing sha",
          state: "ready_to_try",
          revision: 1,
          buildRevision: 1,
          sourceMsgId: "m1",
          sourceIndex: 0,
          createdAt: "2026-12-21T00:00:00.000Z",
          updatedAt: "2026-12-21T00:00:00.000Z",
        }],
      }),
    },
    {
      name: "superseded without supersededBy",
      raw: JSON.stringify({
        schemaVersion: 1,
        teamId: "vibesquad",
        laneId: "mod",
        updatedAt: "2026-12-21T00:00:00.000Z",
        commitments: [{
          id: "cmt_abc123_123456",
          kind: "idea",
          title: "Orphan",
          state: "superseded",
          revision: 2,
          buildRevision: 0,
          sourceMsgId: "m1",
          sourceIndex: 0,
          createdAt: "2026-12-21T00:00:00.000Z",
          updatedAt: "2026-12-21T00:00:00.000Z",
        }],
      }),
    },
  ];

  for (const tc of cases) {
    const { scope, opts, file } = makeFixture();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, tc.raw, "utf8");

    assert.throws(
      () => readLedger(scope, opts),
      (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.CORRUPT,
      `readLedger should fail closed on ${tc.name}`,
    );
    await assert.rejects(
      () => addCommitment(scope, { kind: "bug", title: "New", sourceMsgId: "m-new", sourceIndex: 0 }, opts),
      (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.CORRUPT,
      `addCommitment should fail closed on ${tc.name}`,
    );
    // Corrupt file must remain untouched on disk
    assert.equal(readFileSync(file, "utf8"), tc.raw);
  }

  // Symlinked ledger path also fails closed
  const { scope, opts, rootDir, file } = makeFixture();
  const target = join(rootDir, "elsewhere.json");
  writeFileSync(target, "{}", "utf8");
  mkdirSync(dirname(file), { recursive: true });
  symlinkSync(target, file);
  assert.throws(
    () => readLedger(scope, opts),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.CORRUPT,
  );
});

test("M1 regression: setCommitment applies field edits and state transition atomically under one lock", async () => {
  const { ledger } = makeFixture();
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "Original title",
    sourceMsgId: "msg-m1",
    sourceIndex: 0,
  });

  // Invalid transition (noted -> adopted) with title edit must fail without committing title or bumping revision
  await assert.rejects(
    () => ledger.set(c.id, { title: "Partial edit", state: "adopted", expectedRevision: 1 }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  const unchanged = ledger.get(c.id);
  assert.equal(unchanged.title, "Original title");
  assert.equal(unchanged.revision, 1);
  assert.equal(unchanged.state, "noted");

  // Valid combined edit + transition commits atomically in one revision bump (sha disallowed on revision bump)
  const updated = await ledger.set(c.id, {
    title: "Updated title",
    kind: "work",
    state: "building",
    workId: "wrk_m1",
    expectedRevision: 1,
  });
  assert.equal(updated.commitment.title, "Updated title");
  assert.equal(updated.commitment.kind, "work");
  assert.equal(updated.commitment.state, "building");
  assert.equal(updated.commitment.revision, 2);
  assert.equal(updated.commitment.buildRevision, 2);
  assert.equal(updated.commitment.workId, "wrk_m1");
  assert.equal(updated.commitment.sha, undefined);

  // Non-revising transition to building can stamp sha
  const stamped = await ledger.set(c.id, { state: "building", sha: "abc1234567", expectedRevision: 2 });
  assert.equal(stamped.commitment.revision, 2);
  assert.equal(stamped.commitment.sha, "abc1234567");

  // Cannot sneak sha mutation during set -> held
  await assert.rejects(
    () => ledger.set(c.id, { title: "Should fail", state: "held", sha: "9999999aaa" }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  assert.equal(ledger.get(c.id).title, "Updated title");
  assert.equal(ledger.get(c.id).state, "building");
  assert.equal(ledger.get(c.id).revision, 2);
});

test("M2 regression: writeLedgerAtomic never overwrites target in place on rename failure and unlinks .tmp", () => {
  const dir = mkdtempSync(join(tmpdir(), "commitments-atomic-"));
  const target = join(dir, "ledger.json");
  writeFileSync(target, '{"original":true}\n', "utf8");

  assert.throws(
    () => writeLedgerAtomic(target, '{"corrupted":true}\n', {
      rename: () => {
        const err = new Error("simulated rename failure");
        err.code = "EXDEV";
        throw err;
      },
    }),
    /simulated rename failure/,
  );

  // Target must remain untouched and no .tmp files left behind
  assert.equal(readFileSync(target, "utf8"), '{"original":true}\n');
  assert.deepEqual(readdirSync(dir), ["ledger.json"]);
});

test("H1 regression: releaseCommitment verifies runtime stamp when provided", async () => {
  const { scope, opts, ledger } = makeFixture();
  const { commitment: c } = await ledger.add({
    kind: "bug",
    title: "Stamp-checked release",
    sourceMsgId: "msg-h1-rel",
    sourceIndex: 0,
  });
  await ledger.transition(c.id, "building", { sha: "aaaaaaa1111111" });
  await ledger.markReady(c.id, { buildRevision: 1, currentStampCommit: "aaaaaaa1111111" });
  await ledger.hold(c.id);

  // Explicit release to ready_to_try with mismatched or null stamp must throw
  await assert.rejects(
    () => releaseCommitment(scope, c.id, { state: "ready_to_try" }, { ...opts, currentStampCommit: "bbbbbbb2222222" }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );
  await assert.rejects(
    () => releaseCommitment(scope, c.id, { state: "ready_to_try" }, { ...opts, currentStampCommit: null }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
  );

  // Implicit release with mismatched stamp demotes to building
  const demoted = await releaseCommitment(scope, c.id, {}, { ...opts, getCurrentStampCommit: () => "bbbbbbb2222222" });
  assert.equal(demoted.commitment.state, "building");

  // Re-ready, hold, and release with matching stamp restores ready_to_try
  await ledger.markReady(c.id, { buildRevision: 1 }, { getCurrentStampCommit: () => "aaaaaaa1111111" });
  await ledger.hold(c.id);
  const restored = await releaseCommitment(scope, c.id, {}, { ...opts, getCurrentStampCommit: () => "aaaaaaa" });
  assert.equal(restored.commitment.state, "ready_to_try");
});
