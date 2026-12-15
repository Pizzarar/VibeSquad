import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { updateJsonFile, withFileLock } from "../server/file-lock.mjs";
import {
  broadenJudgmentScope, getJudgment, getObjectJudgmentSummary, isValidJudgmentId, isValidObjectRef,
  listJudgments, parseObjectRef, recordJudgment, revokeJudgment, setJudgmentScope,
} from "../server/judgments.mjs";
import { getVersion, protectVersion, pruneVersions, registerVersion } from "../server/playable-versions.mjs";

const project = "Game_1.demo-2";
const objectRef = "encounter:world:coin-hud";
const other = "sprite:coin";
const unknown = "jdg_unknown";
const ref = judgment => "judgment:" + judgment.judgmentId;

async function setup(t) {
  const homeDir = mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || tmpdir(), "vs-judgments-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const opts = { homeDir };
  const dir = path.join(homeDir, "playable-versions", project);
  const file = path.join(dir, "judgments.json");
  const versions = path.join(dir, "versions.json");
  const register = async commit => (await registerVersion({ project, commit, kind: "ref" }, opts)).versionId;
  const first = await register("abcdef0");
  const second = await register("abcdef1");
  const record = (kind, overrides) => recordJudgment({ project, objectRef, versionId: first, kind, ...overrides }, opts);
  const refs = id => getVersion(project, id, opts).protectedBy;
  return { opts, file, versions, first, second, record, refs };
}

test("judgment IDs and object refs validate without normalizing opaque IDs", () => {
  for (const id of ["jdg_a-9_01", "jdg_" + "x".repeat(32)]) assert.ok(isValidJudgmentId(id));
  for (const id of [null, "pv_123456", "jdg_12345", "jdg_12345A", "jdg_" + "x".repeat(33)]) {
    assert.equal(isValidJudgmentId(id), false);
  }
  assert.deepEqual(parseObjectRef("hud-2:coin: A "), { kind: "hud-2", id: "coin: A " });
  assert.ok(isValidObjectRef(objectRef));
  for (const value of [null, 1, "sprite", ":coin", "Sprite:a", "2d:x", "a_b:x", "a:", "a: \t", "a:x\r", "a:x\ny"]) {
    assert.equal(parseObjectRef(value), null);
    assert.equal(isValidObjectRef(value), false);
  }
});

test("local judgments persist with defaults, project isolation and both home options", async t => {
  const { opts, first, file, record, refs } = await setup(t);
  assert.equal(getJudgment(project, unknown, opts), null);
  assert.deepEqual(getObjectJudgmentSummary(project, objectRef, opts),
    { objectRef, active: { keep: null, prefer: null, protect: null }, rejections: [], history: [] });
  assert.equal(existsSync(file), false);
  const keep = await record("keep");
  assert.match(keep.judgmentId, /^jdg_[a-z0-9]+_[0-9a-f]{6}$/);
  assert.deepEqual(keep, {
    judgmentId: keep.judgmentId, project, objectRef, versionId: first, kind: "keep",
    scope: "local", status: "active", note: null, preferredOver: [], evidenceRefs: [], contextRef: null,
    createdAt: new Date(keep.createdAt).toISOString(), createdBy: null, supersededBy: null, revokedAt: null, meta: {},
  });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { schemaVersion: 1, project, judgments: [keep] });
  assert.deepEqual(getJudgment(project, keep.judgmentId, { baseDir: opts.homeDir }), keep);
  assert.deepEqual(listJudgments("other", {}, opts), []);
  assert.deepEqual(refs(first), []);
});

test("invalid fields and non-local scope fail before creating the store", async t => {
  const { opts, record, file } = await setup(t);
  for (const [overrides, code] of [
    [{ project: "../escape" }, "INVALID_PROJECT"], [{ objectRef: "bad" }, "INVALID_OBJECT_REF"],
    [{ versionId: "bad" }, "INVALID_VERSION_ID"], [{ kind: "flag" }, "INVALID_KIND"],
    [{ scope: "broad" }, "INVALID_SCOPE"], [{ scope: null }, "INVALID_SCOPE"],
    [{ preferredOver: "pv_123456" }, "INVALID_PREFERRED_OVER"], [{ preferredOver: ["bad"] }, "INVALID_PREFERRED_OVER"],
    [{ note: 2 }, "INVALID_FIELD"], [{ createdBy: false }, "INVALID_FIELD"],
    [{ meta: [] }, "INVALID_META"], [{ meta: new Date() }, "INVALID_META"], [{ meta: null }, "INVALID_META"],
  ]) await assert.rejects(record("keep", overrides), { code });
  assert.throws(() => getObjectJudgmentSummary("../bad", objectRef, opts), { code: "INVALID_PROJECT" });
  assert.throws(() => getObjectJudgmentSummary(project, undefined, opts), { code: "INVALID_OBJECT_REF" });
  assert.throws(() => getJudgment(project, "invalid", opts), { code: "INVALID_JUDGMENT_ID" });
  assert.equal(existsSync(file), false);
});

test("missing and pruned versions leave history unchanged", async t => {
  const { opts, record, first, file } = await setup(t);
  await assert.rejects(record("keep", { versionId: "pv_unknown" }), { code: "VERSION_NOT_FOUND" });
  assert.equal(existsSync(file), false);
  await record("prefer");
  const before = readFileSync(file, "utf8");
  const result = await pruneVersions(project, { keepUnprotected: 1, apply: true }, opts);
  assert.deepEqual(result.pruned, [first]);
  for (const kind of ["prefer", "protect"]) await assert.rejects(record(kind), { code: "VERSION_NOT_READY" });
  assert.equal(readFileSync(file, "utf8"), before);
});

test("supersession is per object and kind, filters and summary retain newest-first history", async t => {
  const { opts, record, first, second } = await setup(t);
  const keep = await record("keep");
  const old = await record("prefer");
  const another = await record("prefer", { objectRef: other });
  const details = { versionId: second, preferredOver: [first], createdBy: "tester", note: "clearer", meta: { score: 2 } };
  const prefer = await record("prefer", details);
  const protect = await record("protect");
  const superseded = { ...old, status: "superseded", supersededBy: prefer.judgmentId };
  assert.deepEqual(getJudgment(project, prefer.judgmentId, opts), { ...prefer, ...details });
  const list = filters => listJudgments(project, filters, opts);
  assert.deepEqual(list(), [protect, prefer, another, superseded, keep]);
  assert.deepEqual(list({ objectRef: other }), [another]);
  assert.deepEqual(list({ versionId: second }), [prefer]);
  assert.deepEqual(list({ kind: "prefer" }), [prefer, another, superseded]);
  assert.deepEqual(list({ status: "superseded" }), [superseded]);
  assert.deepEqual(list({ objectRef, versionId: first, kind: "prefer", status: "active" }), []);
  assert.deepEqual(getObjectJudgmentSummary(project, objectRef, opts), {
    objectRef, active: { keep, prefer, protect }, rejections: [], history: [protect, prefer, superseded, keep],
  });
});

test("scope changes and revocation require an active judgment", async t => {
  const { opts, record } = await setup(t);
  const old = await record("keep");
  assert.deepEqual(await broadenJudgmentScope(project, old.judgmentId, opts), { ...old, scope: "broad" });
  assert.equal(getJudgment(project, old.judgmentId, opts).scope, "broad");
  assert.deepEqual(await setJudgmentScope(project, old.judgmentId, "local", opts), old);
  await assert.rejects(setJudgmentScope(project, old.judgmentId, "all", opts), { code: "INVALID_SCOPE" });
  const keep = await record("keep");
  const revoked = await revokeJudgment(project, keep.judgmentId, opts);
  assert.deepEqual(revoked, { ...keep, status: "revoked", revokedAt: new Date(revoked.revokedAt).toISOString() });
  for (const id of [old.judgmentId, keep.judgmentId, unknown]) {
    const code = id === unknown ? "JUDGMENT_NOT_FOUND" : "JUDGMENT_NOT_ACTIVE";
    await assert.rejects(setJudgmentScope(project, id, "local", opts), { code });
    await assert.rejects(revokeJudgment(project, id, opts), { code });
  }
  assert.deepEqual(listJudgments(project, { status: "revoked" }, opts), [revoked]);
  assert.equal(getObjectJudgmentSummary(project, objectRef, opts).active.keep, null);
});

test("protection follows a replacement across versions and blocks pruning until revoked", async t => {
  const { opts, first, second, refs, record } = await setup(t);
  const old = await record("protect");
  assert.deepEqual(refs(first), [ref(old)]);
  const next = await record("protect", { versionId: second });
  assert.deepEqual(refs(first), []);
  assert.deepEqual(refs(second), [ref(next)]);
  const prune = () => pruneVersions(project, { keepUnprotected: 0, apply: true }, opts);
  assert.deepEqual((await prune()).pruned, [first]);
  await revokeJudgment(project, next.judgmentId, opts);
  assert.deepEqual(refs(second), []);
  assert.deepEqual((await prune()).pruned, [second]);
});

test("same-version replacement and revoke preserve unrelated protection refs", async t => {
  const { opts, first, refs, record } = await setup(t);
  await protectVersion(project, first, "manual:one", opts);
  const another = await record("protect", { objectRef: other });
  const old = await record("protect");
  const next = await record("protect");
  assert.deepEqual(refs(first), ["manual:one", ref(another), ref(next)]);
  assert.equal(getJudgment(project, old.judgmentId, opts).supersededBy, next.judgmentId);
  await revokeJudgment(project, next.judgmentId, opts);
  assert.deepEqual(refs(first), ["manual:one", ref(another)]);
});

test("superseding tolerates a version that has disappeared", async t => {
  const { opts, first, second, record, versions, refs } = await setup(t);
  const old = await record("protect");
  await updateJsonFile(versions, store => { store.versions = store.versions.filter(v => v.versionId !== first); });
  const next = await record("protect", { versionId: second });
  assert.deepEqual(refs(second), [ref(next)]);
  assert.equal(getJudgment(project, old.judgmentId, opts).supersededBy, next.judgmentId);
});

test("a racing prune defeats protect under the inner lock without superseding history", async t => {
  const { file, versions, second, record, first, refs } = await setup(t);
  const old = await record("protect");
  const before = readFileSync(file, "utf8");
  let pending;
  await updateJsonFile(versions, store => {
    pending = record("protect", { versionId: second });
    assert.ok(existsSync(file + ".lock"));
    store.versions.find(v => v.versionId === second).status = "pruned";
  });
  await assert.rejects(pending, { code: "VERSION_NOT_READY" });
  assert.equal(readFileSync(file, "utf8"), before);
  assert.deepEqual(refs(first), [ref(old)]);
  assert.deepEqual(refs(second), []);
});

test("lost judgment lock rolls back only the new protection before rejecting", async t => {
  const { first, record, file, refs } = await setup(t);
  const old = await record("protect");
  const before = readFileSync(file, "utf8");
  // Uncontended version writes run synchronously. Simulate a reap before the awaited commit.
  const pending = record("protect");
  assert.equal(refs(first).length, 2);
  assert.equal(readFileSync(file, "utf8"), before);
  rmSync(file + ".lock");
  await assert.rejects(pending, { code: "ELOCKLOST" });
  assert.equal(readFileSync(file, "utf8"), before);
  assert.deepEqual(refs(first), [ref(old)]);
});

test("concurrent writers serialize version checks, history and protection cleanup", async t => {
  const { opts, file, first, record, refs } = await setup(t);
  let pending;
  await withFileLock(file, () => {
    pending = Promise.all([record("protect"), record("protect"), record("protect")]);
    assert.deepEqual(refs(first), []);
  });
  await pending;
  const history = listJudgments(project, {}, opts);
  assert.deepEqual(history.map(j => j.status), ["active", "superseded", "superseded"]);
  assert.deepEqual(history.map(j => j.supersededBy), [null, history[0].judgmentId, history[1].judgmentId]);
  assert.deepEqual(refs(first), [ref(history[0])]);
});

test("a waiting writer checks the version after taking the outer lock and keeps the original store root", async t => {
  const { opts, file, refs } = await setup(t);
  const versionId = "pv_future";
  const options = { baseDir: opts.homeDir };
  let pending;
  await withFileLock(file, async () => {
    pending = recordJudgment({ project, objectRef, versionId, kind: "protect" }, options);
    options.baseDir = path.join(opts.homeDir, "other");
    await registerVersion({ project, versionId, kind: "ref", commit: "abcdef2" }, opts);
  });
  const judgment = await pending;
  assert.deepEqual(refs(versionId), [ref(judgment)]);
  assert.deepEqual(listJudgments(project, {}, opts), [judgment]);
  assert.equal(existsSync(options.baseDir), false);
});

test("revocation commits before releasing protection and holds the outer lock through cleanup", async t => {
  const { opts, file, versions, first, refs, record } = await setup(t);
  const judgment = await record("protect");
  let pending;
  await withFileLock(versions, () => {
    pending = revokeJudgment(project, judgment.judgmentId, opts);
    assert.equal(getJudgment(project, judgment.judgmentId, opts).status, "revoked");
    assert.deepEqual(refs(first), [ref(judgment)]);
    assert.ok(existsSync(file + ".lock"));
  });
  await pending;
  assert.deepEqual(refs(first), []);
  assert.equal(existsSync(file + ".lock"), false);
});

test("corrupt and mismatched stores are never replaced", async t => {
  const { file, record, refs, first } = await setup(t);
  for (const raw of ["{", JSON.stringify({ schemaVersion: 1, project: "other", judgments: [] }),
    JSON.stringify({ schemaVersion: 1, project, judgments: [{}] })]) {
    writeFileSync(file, raw);
    await assert.rejects(record("protect"), raw === "{" ? SyntaxError : { code: "INVALID_STORE" });
    assert.equal(readFileSync(file, "utf8"), raw);
    assert.deepEqual(refs(first), []);
  }
});

test("judgments refuse symlinks on reads and writes", { skip: process.platform === "win32" }, async t => {
  const { opts, record, file, versions } = await setup(t);
  symlinkSync(versions, file);
  assert.throws(() => listJudgments(project, {}, opts), { code: "INVALID_STORE_PATH" });
  await assert.rejects(record("protect"), { code: "INVALID_STORE_PATH" });
});
