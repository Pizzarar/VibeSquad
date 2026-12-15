import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DUAL_BUILD_COST_THRESHOLD, getEvidence, isProtectedEvidence, isValidEvidenceId, listEvidence,
  protectEvidence, pruneEvidence, recommendedEvidenceKind, registerEvidence, unprotectEvidence,
} from "../server/evidence.mjs";
import { updateJsonFile, withFileLock } from "../server/file-lock.mjs";
import { getJudgment, getObjectJudgmentSummary, recordJudgment, revokeJudgment } from "../server/judgments.mjs";
import {
  getJudgingSession, getVersion, isProtectedVersion, markVersionPlayed, parkJudgingSession, pinJudgingSession,
  protectVersion, pruneVersions, registerVersion, resumeJudgingSession, unpinJudgingSession, updateReviewPosition,
} from "../server/playable-versions.mjs";

const project = "return-demo";
const objectRef = "scene:world";
const contextRef = "thread:scene:1";
const promiseRef = "promise:world";
const purge = { keepUnprotected: 0, apply: true };

function setup(t) {
  const homeDir = mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || tmpdir(), "vs-return-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const opts = { homeDir };
  const dir = path.join(homeDir, "playable-versions", project);
  const build = async () => (await registerVersion({ project, kind: "ref", commit: "abc1234" }, opts)).versionId;
  const version = id => getVersion(project, id, opts);
  const register = input => registerEvidence({ project, kind: "capture", ...input }, opts);
  const evidence = id => getEvidence(project, id, opts);
  const session = () => getJudgingSession(project, opts);
  return { opts, build, version, register, evidence, session, versions: path.join(dir, "versions.json"),
    file: path.join(dir, "evidence.json"), judgments: path.join(dir, "judgments.json") };
}

test("concurrent rejections append with evidence and context, revocation leaves history and protection intact", async t => {
  const { opts, build, version, register, judgments } = setup(t);
  const versionId = await build();
  const record = input => recordJudgment({ project, versionId, objectRef, kind: "reject", ...input }, opts);
  const summary = () => getObjectJudgmentSummary(project, objectRef, opts);
  const protect = await record({ kind: "protect" });
  const evidenceRefs = ["evidence:" + (await register()).evidenceId];
  const first = await record({ evidenceRefs, contextRef });
  assert.deepEqual(getJudgment(project, first.judgmentId, opts), { ...first, evidenceRefs, contextRef });
  let pending;
  await withFileLock(judgments, () => {
    pending = Promise.all([record({ note: "scale" }), record({ note: "lighting" })]);
  });
  const additions = await pending;
  const { active, history, rejections } = summary();
  assert.deepEqual(active, { keep: null, prefer: null, protect });
  assert.deepEqual(new Set(rejections), new Set([first, ...additions]));
  assert.deepEqual(history, [...rejections, protect]);
  assert.deepEqual(history.slice(-2), [first, protect]);
  const revoked = await revokeJudgment(project, first.judgmentId, opts);
  assert.equal(revoked.status, "revoked");
  assert.deepEqual(summary().rejections, rejections.slice(0, 2));
  assert.deepEqual(summary().history.at(-2), revoked);
  assert.deepEqual(version(versionId).protectedBy, ["judgment:" + protect.judgmentId]);
  for (const refs of [null, "evidence:evd_123456", ["evd_123456"], ["other:evd_123456"], ["evidence:bad"], [1]]) {
    await assert.rejects(record({ evidenceRefs: refs }), { code: "INVALID_EVIDENCE_REFS" });
  }
  await assert.rejects(record({ contextRef: "thread:" }), { code: "INVALID_CONTEXT_REF" });
});

test("legacy Unit 1 and 2 files gain defaults on read without migration or lost state on write", async t => {
  const { opts, build, session, versions, judgments } = setup(t);
  const versionId = await build();
  await pinJudgingSession(project, versionId, opts);
  const keep = await recordJudgment({ project, versionId, objectRef, kind: "keep" }, opts);
  await updateJsonFile(versions, store => {
    delete store.session.parked;
    delete store.session.reviewPosition;
    delete store.session.contextRefs;
  });
  await updateJsonFile(judgments, store => {
    delete store.judgments[0].evidenceRefs;
    delete store.judgments[0].contextRef;
  });
  const before = [versions, judgments].map(file => readFileSync(file, "utf8"));
  assert.deepEqual(session().parked, { active: false, parkedAt: null, resumedAt: null, protectedVersionIds: [] });
  assert.equal(session().reviewPosition, null);
  assert.deepEqual(session().contextRefs, []);
  assert.deepEqual(getJudgment(project, keep.judgmentId, opts), keep);
  assert.deepEqual([versions, judgments].map(file => readFileSync(file, "utf8")), before);
  await recordJudgment({ project, versionId, objectRef, kind: "reject" }, opts);
  assert.deepEqual(getObjectJudgmentSummary(project, objectRef, opts).active.keep, keep);
  assert.equal((await parkJudgingSession(project, {}, opts)).pinnedVersionId, versionId);
});

test("domain matching, explicit mismatch warning, canonical IDs and filtered evidence history", async t => {
  const { opts, register, evidence, build } = setup(t);
  const versionId = await build();
  const records = [];
  for (const [domain, kind] of Object.entries({
    appearance: "capture", motion: "recording", interaction: "playable", "technical-failure": "repro",
  })) {
    assert.equal(recommendedEvidenceKind(domain), kind);
    const record = await register({ domain, kind, objectRef, versionId, contextRef });
    assert.match(record.evidenceId, /^evd_[a-z0-9]+_[0-9a-f]{6}$/);
    assert.ok(isValidEvidenceId(record.evidenceId));
    assert.equal(record.fidelity, "placeholder");
    assert.equal(record.alternativeMode, "shared-parameterized");
    assert.deepEqual(evidence(record.evidenceId), record);
    assert.deepEqual(listEvidence(project, { domain, kind, objectRef, versionId }, opts), [record]);
    records.unshift(record);
  }
  assert.deepEqual(listEvidence(project, {}, opts), records);
  for (const domain of ["unknown", "constructor", "__proto__", ["appearance"]]) {
    assert.equal(recommendedEvidenceKind(domain), null);
    await assert.rejects(register({ domain, allowDomainMismatch: true }), { code: "INVALID_DOMAIN" });
  }
  for (const allowDomainMismatch of [undefined, false, 1, "true"]) {
    await assert.rejects(register({ domain: "motion", allowDomainMismatch }), { code: "EVIDENCE_DOMAIN_MISMATCH" });
  }
  const mismatch = await register({ domain: "motion", allowDomainMismatch: true });
  assert.equal(evidence(mismatch.evidenceId).domainMismatch.expected, "recording");
  assert.equal(mismatch.domainMismatch.actual, "capture");
  assert.ok(mismatch.domainMismatch.reason);
});

test("registry validates IDs, links, metadata, duplicates and version readiness", async t => {
  const { opts, register, build } = setup(t);
  for (const [input, code] of [
    [{ kind: undefined }, "INVALID_KIND"], [{ kind: "photo" }, "INVALID_KIND"],
    [{ evidenceId: "evd_short" }, "INVALID_EVIDENCE_ID"], [{ versionId: "bad" }, "INVALID_VERSION_ID"],
    [{ versionId: "pv_absent" }, "VERSION_NOT_FOUND"], [{ objectRef: "scene" }, "INVALID_OBJECT_REF"],
    [{ contextRef: 1 }, "INVALID_CONTEXT_REF"], [{ promiseRef: "" }, "INVALID_PROMISE_REF"],
    [{ uri: 1 }, "INVALID_FIELD"], [{ summary: [] }, "INVALID_FIELD"], [{ createdBy: false }, "INVALID_FIELD"],
    [{ artBudgetId: {} }, "INVALID_FIELD"], [{ meta: new Date() }, "INVALID_META"],
    [{ fidelity: "draft" }, "INVALID_FIDELITY"], [{ alternativeMode: "dual" }, "INVALID_ALTERNATIVE_MODE"],
  ]) await assert.rejects(register(input), { code });
  const evidenceId = "evd_custom";
  await register({ evidenceId });
  await assert.rejects(register({ evidenceId }), { code: "DUPLICATE_EVIDENCE_ID" });
  const versionId = await build();
  await pruneVersions(project, purge, opts);
  await assert.rejects(register({ versionId }), { code: "VERSION_NOT_READY" });
});

test("draft sample caps and production art budgets persist separately per promise", async t => {
  const { opts, register } = setup(t);
  for (const draftSampleCap of [0, -1, 1.5, "1", Infinity]) {
    await assert.rejects(register({ fidelity: "draft-sample", draftSampleCap }), { code: "INVALID_DRAFT_SAMPLE_CAP" });
  }
  const draft = await register({ fidelity: "draft-sample", draftSampleCap: 2, promiseRef });
  assert.equal(draft.draftSampleCap, 2);
  assert.equal((await register({ fidelity: "draft-sample" })).draftSampleCap, null);
  const production = await register({ fidelity: "production", promiseRef, artBudgetId: "budget:world" });
  await register({ fidelity: "production", promiseRef: "promise:sky", artBudgetId: "budget:sky" });
  assert.deepEqual(listEvidence(project, { promiseRef, fidelity: "production" }, opts), [production]);
});

test("dual builds require all owner conditions and a reason strictly above one third", async t => {
  const { register, evidence, file } = setup(t);
  const dual = dualBuildAuth => register({ alternativeMode: "dual-build", dualBuildAuth });
  const auth = { experiential: true, highReversalCost: true, authorizedBy: "owner", incrementalCostRatio: 1 / 3 };
  assert.equal(DUAL_BUILD_COST_THRESHOLD, 1 / 3);
  for (const invalid of [null, undefined, {}, { ...auth, experiential: 1 }, { ...auth, authorizedBy: "lead" },
    { ...auth, highReversalCost: false }, ...[-1, NaN, Infinity, "0"].map(incrementalCostRatio => ({ ...auth, incrementalCostRatio }))]) {
    await assert.rejects(dual(invalid), { code: "DUAL_BUILD_UNAUTHORIZED" });
  }
  for (const overrideReason of [undefined, "", "  ", true]) {
    await assert.rejects(dual({ ...auth, incrementalCostRatio: 0.34, overrideReason }), { code: "DUAL_BUILD_COST_EXCEEDED" });
  }
  await dual({ ...auth, incrementalCostRatio: 0 });
  await dual({ ...auth, incrementalCostRatio: 0.5, overrideReason: "compare timing" });
  let pending;
  await withFileLock(file, () => {
    pending = dual(auth);
    auth.incrementalCostRatio = 1;
  });
  const accepted = await pending;
  assert.equal(evidence(accepted.evidenceId).dualBuildAuth.incrementalCostRatio, 1 / 3);
});

test("protected evidence and backing version survive pruning until the last concurrent ref is released", async t => {
  const { opts, register, build, version, evidence, file, versions } = setup(t);
  const versionId = await build();
  const { evidenceId } = await register({ versionId });
  const old = await register();
  const latest = await register();
  const protect = ref => protectEvidence(project, evidenceId, ref, opts);
  const release = ref => unprotectEvidence(project, evidenceId, ref, opts);
  await assert.rejects(protect(" "), { code: "INVALID_REF" });
  await Promise.all([protect("a"), protect("b"), protect("a")]);
  assert.deepEqual(new Set(evidence(evidenceId).protectedBy), new Set(["a", "b"]));
  await release("a");
  assert.ok(isProtectedEvidence(evidence(evidenceId)));
  assert.deepEqual(listEvidence(project, { protectedOnly: true }, opts), [evidence(evidenceId)]);
  assert.deepEqual(version(versionId).protectedBy, ["evidence:" + evidenceId]);
  assert.deepEqual((await pruneVersions(project, purge, opts)).keptProtected, [versionId]);
  const before = readFileSync(file, "utf8");
  const preview = await pruneEvidence(project, { keepUnprotected: 1 }, opts);
  assert.deepEqual(preview, { applied: false, keepUnprotected: 1, pruned: [old.evidenceId],
    keptUnprotected: [latest.evidenceId], keptProtected: [evidenceId] });
  assert.equal(readFileSync(file, "utf8"), before);
  assert.deepEqual(await pruneEvidence(project, { keepUnprotected: 1, apply: true }, opts), { ...preview, applied: true });
  assert.equal(evidence(old.evidenceId).status, "pruned");
  await assert.rejects(protectEvidence(project, old.evidenceId, "a", opts), { code: "EVIDENCE_NOT_ACTIVE" });
  let pending;
  await withFileLock(versions, () => {
    pending = release("b");
    assert.ok(existsSync(file + ".lock"));
    assert.deepEqual(evidence(evidenceId).protectedBy, []);
    assert.deepEqual(version(versionId).protectedBy, ["evidence:" + evidenceId]);
  });
  await pending;
  assert.deepEqual(version(versionId).protectedBy, []);
  assert.deepEqual((await pruneVersions(project, purge, opts)).pruned, [versionId]);
  assert.deepEqual((await pruneEvidence(project, purge, opts)).pruned, [latest.evidenceId, evidenceId]);
});

test("lost evidence lock rolls back only newly added version protection", async t => {
  const { opts, register, build, version, file, evidence } = setup(t);
  const versionId = await build();
  const { evidenceId } = await register({ versionId });
  const protect = ref => protectEvidence(project, evidenceId, ref, opts);
  for (const existing of [false, true]) {
    if (existing) await protect("first");
    const before = evidence(evidenceId);
    const refs = version(versionId).protectedBy;
    const pending = protect("second");
    assert.deepEqual(version(versionId).protectedBy, ["evidence:" + evidenceId]);
    rmSync(file + ".lock");
    await assert.rejects(pending, { code: "ELOCKLOST" });
    assert.deepEqual(version(versionId).protectedBy, refs);
    assert.deepEqual(evidence(evidenceId), before);
  }
});

test("a reaped evidence writer cannot undo its successor's version protection", async t => {
  const { opts, build, register, file, evidence, version } = setup(t);
  const versionId = await build();
  const { evidenceId } = await register({ versionId });
  const first = protectEvidence(project, evidenceId, "first", opts);
  rmSync(file + ".lock");
  const next = protectEvidence(project, evidenceId, "next", opts);
  await Promise.all([assert.rejects(first, { code: "ELOCKLOST" }), next]);
  assert.deepEqual(evidence(evidenceId).protectedBy, ["next"]);
  assert.deepEqual(version(versionId).protectedBy, ["evidence:" + evidenceId]);
});

test("a reaped unprotect waiting on the version lock cannot release its successor's ref", async t => {
  const { opts, build, register, file, versions, evidence, version } = setup(t);
  const versionId = await build();
  const { evidenceId } = await register({ versionId });
  await protectEvidence(project, evidenceId, "first", opts);
  let pending;
  await withFileLock(versions, () => {
    pending = unprotectEvidence(project, evidenceId, "first", opts);
    assert.deepEqual(evidence(evidenceId).protectedBy, []);
    rmSync(file + ".lock");
  });
  await protectEvidence(project, evidenceId, "next", opts);
  await assert.rejects(pending, { code: "ELOCKLOST" });
  assert.deepEqual(evidence(evidenceId).protectedBy, ["next"]);
  assert.deepEqual(version(versionId).protectedBy, ["evidence:" + evidenceId]);
});

test("a competing prune cannot leave protected evidence pointing to a pruned build", async t => {
  const { opts, register, build, versions, evidence } = setup(t);
  const versionId = await build();
  const { evidenceId } = await register({ versionId });
  let pending;
  await updateJsonFile(versions, store => {
    pending = protectEvidence(project, evidenceId, "accepted", opts);
    store.versions[0].status = "pruned";
  });
  await assert.rejects(pending, { code: "VERSION_NOT_READY" });
  assert.deepEqual(evidence(evidenceId).protectedBy, []);
});

test("review position patches validate refs, stamp updates, deduplicate context and allow clearing", async t => {
  const { opts, session } = setup(t);
  const update = input => updateReviewPosition(project, input, opts);
  const position = { objectRef, promiseRef, evidenceId: "evd_123456", cursor: "00:13", note: null };
  const { reviewPosition } = await update({ reviewPosition: position });
  assert.deepEqual(reviewPosition, { ...position, updatedAt: new Date(reviewPosition.updatedAt).toISOString() });
  await update({ contextRefs: [contextRef, "proposal:1", contextRef] });
  const saved = session();
  assert.deepEqual(saved.reviewPosition, reviewPosition);
  assert.deepEqual(saved.contextRefs, [contextRef, "proposal:1"]);
  for (const invalid of [[], new Date(), 1, { evidenceId: "bad" }, { promiseRef: "" }, { objectRef: 1 },
    { cursor: 4 }, { note: {} }]) {
    await assert.rejects(update({ reviewPosition: invalid }), { code: "INVALID_REVIEW_POSITION" });
  }
  for (const contextRefs of [null, "work:abc", ["bad"]]) {
    await assert.rejects(update({ contextRefs }), { code: "INVALID_CONTEXT_REFS" });
  }
  assert.deepEqual(session(), saved);
  assert.equal((await update({ reviewPosition: null })).reviewPosition, null);
  assert.deepEqual(session().contextRefs, saved.contextRefs);
});

test("re-parking swaps only stale park refs, resume restores exact review state across concurrent pruning", async t => {
  const { opts, build, session, version, register, versions } = setup(t);
  const pinned = await build();
  const played = await build();
  const stale = await build();
  await pinJudgingSession(project, pinned, opts);
  await markVersionPlayed(project, played, opts);
  const extra = await build();
  const { evidenceId } = await register({ versionId: extra });
  const contextRefs = [contextRef, "work:wrk_review"];
  await parkJudgingSession(project, { extraVersionIds: [stale, extra], reviewPosition: { objectRef, evidenceId },
    contextRefs }, opts);
  assert.deepEqual(version(stale).protectedBy, ["session:park"]);
  const { reviewPosition } = session();
  const parked = await parkJudgingSession(project, { extraVersionIds: [extra, pinned, extra] }, opts);
  assert.equal(parked.parked.active, true);
  assert.deepEqual(parked.parked.protectedVersionIds, [pinned, played, extra]);
  assert.deepEqual(version(stale).protectedBy, []);
  for (const id of [pinned, played, extra]) assert.deepEqual(version(id).protectedBy, ["session:park"]);
  assert.deepEqual((await pruneVersions(project, purge, opts)).pruned, [stale]);
  const incoming = await build();
  await protectVersion(project, incoming, "manual", opts);
  await protectEvidence(project, evidenceId, "accepted", opts);
  let pending;
  await withFileLock(versions, () => {
    pending = Promise.all([resumeJudgingSession(project, opts), pruneVersions(project, purge, opts)]);
  });
  const [resumed, result] = await pending;
  assert.deepEqual(result.pruned, []);
  assert.deepEqual(resumed, {
    pinnedVersionId: pinned, lastPlayedVersionId: played, reviewPosition, contextRefs, incomingVersionIds: [extra, incoming],
    parked: { active: false, parkedAt: parked.parked.parkedAt, resumedAt: new Date(resumed.parked.resumedAt).toISOString(),
      protectedVersionIds: [] },
  });
  assert.deepEqual(session().parked, resumed.parked);
  for (const id of [pinned, played]) {
    assert.deepEqual(version(id).protectedBy, []);
    assert.ok(isProtectedVersion(version(id), session()));
  }
  assert.deepEqual(version(extra).protectedBy, ["evidence:" + evidenceId]);
  await unprotectEvidence(project, evidenceId, "accepted", opts);
  assert.deepEqual((await pruneVersions(project, purge, opts)).pruned, [extra]);
});

test("unpinning while parked retains the park ref until resume", async t => {
  const { opts, build, version } = setup(t);
  const id = await build();
  await pinJudgingSession(project, id, opts);
  await parkJudgingSession(project, {}, opts);
  await unpinJudgingSession(project, opts);
  await markVersionPlayed(project, await build(), opts);
  assert.deepEqual(version(id).protectedBy, ["session:park"]);
  assert.deepEqual((await pruneVersions(project, purge, opts)).pruned, []);
  await resumeJudgingSession(project, opts);
  assert.deepEqual((await pruneVersions(project, purge, opts)).pruned, [id]);
});

test("park preserves missing pinned and last-played builds without marking them ready", async t => {
  const { opts, build, versions, version } = setup(t);
  const pinned = await build(), played = await build();
  await pinJudgingSession(project, pinned, opts);
  await markVersionPlayed(project, played, opts);
  await updateJsonFile(versions, store => {
    for (const item of store.versions) item.status = "missing";
  });
  const { parked } = await parkJudgingSession(project, {}, opts);
  assert.deepEqual(parked.protectedVersionIds, [pinned, played]);
  for (const id of [pinned, played]) {
    assert.equal(version(id).status, "missing");
    assert.deepEqual(version(id).protectedBy, ["session:park"]);
  }
});

test("park checks extra builds under lock and never partially updates on a failed check", async t => {
  const { opts, build, session, version, versions } = setup(t);
  const id = await build();
  const before = session();
  const park = extraVersionIds => parkJudgingSession(project, { extraVersionIds, contextRefs: [contextRef] }, opts);
  for (const ids of [null, id, ["bad"]]) await assert.rejects(park(ids), { code: "INVALID_VERSION_ID" });
  await assert.rejects(park([id, "pv_absent"]), { code: "VERSION_NOT_FOUND" });
  let pending;
  await updateJsonFile(versions, store => {
    pending = park([id]);
    store.versions[0].status = "pruned";
  });
  await assert.rejects(pending, { code: "VERSION_NOT_READY" });
  assert.deepEqual(session(), before);
  assert.deepEqual(version(id).protectedBy, []);
});

test("evidence rejects traversal and preserves corrupt files", async t => {
  const { opts, register, build, file } = setup(t);
  await build();
  for (const slug of ["../escape", "/abs", "a/b", "a..b"]) {
    assert.throws(() => listEvidence(slug, {}, opts), { code: "INVALID_PROJECT" });
    await assert.rejects(register({ project: slug }), { code: "INVALID_PROJECT" });
  }
  for (const raw of ["{", JSON.stringify({ schemaVersion: 1, project, evidence: [{}] })]) {
    writeFileSync(file, raw);
    await assert.rejects(register(), raw === "{" ? SyntaxError : { code: "INVALID_STORE" });
    assert.equal(readFileSync(file, "utf8"), raw);
  }
});

test("evidence rejects file symlinks on reads and writes", { skip: process.platform === "win32" }, async t => {
  const { opts, register, build, file, versions } = setup(t);
  await build();
  symlinkSync(versions, file);
  assert.throws(() => listEvidence(project, {}, opts), { code: "INVALID_STORE_PATH" });
  await assert.rejects(register(), { code: "INVALID_STORE_PATH" });
});
