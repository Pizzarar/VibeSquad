// C1 (docs/PLAN_TRY_FIRST_1221.md): typed verdict bound to {commit, artifactHash}, and the artifact hash recorded at registerVersion.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyVerdict, evaluateVerdictGate, GATE_EXIT, VERDICT_STATUS } from "../server/verdict.mjs";
import { getVersion, hashArtifact, registerVersion } from "../server/playable-versions.mjs";

const X = "a".repeat(40);
const Y = "b".repeat(40);
const ART = "1".repeat(64);
const ART2 = "2".repeat(64);
const pass = (sha) => `PASS 0/0/1 ${sha}\nlooks good`;
const failMsg = (sha) => `FAIL 1/0/0 ${sha}\nH1 broken`;
const reviewer = { id: "r1", title: "Review", labels: { profile: "Review - Gemini" } };

test("statuses are the five typed values", () => {
  assert.deepEqual([...VERDICT_STATUS], ["pass", "fail", "unreadable", "stale", "unchecked"]);
});

test("PASS / FAIL bound to the same commit and artifact", () => {
  const b = { commit: X, artifactHash: ART };
  const p = classifyVerdict({ text: pass(X), reviewed: b, current: b });
  assert.equal(p.status, "pass");
  assert.deepEqual({ commit: p.commit, artifactHash: p.artifactHash }, { commit: X, artifactHash: ART });
  assert.equal(classifyVerdict({ text: failMsg(X.slice(0, 8)), reviewed: b, current: b }).status, "fail");
});

test("a verdict for commit X does not clear a later commit Y (stale)", () => {
  const r = classifyVerdict({ text: pass(X), reviewed: { commit: X, artifactHash: ART }, current: { commit: Y, artifactHash: ART } });
  assert.equal(r.status, "stale");
  assert.match(r.reason, /commit/);
  // A FAIL on X says nothing about Y either.
  assert.equal(classifyVerdict({ text: failMsg(X), current: { commit: Y } }).status, "stale");
});

test("a rebuilt artifact on the same commit is stale", () => {
  const r = classifyVerdict({ text: pass(X), reviewed: { commit: X, artifactHash: ART }, current: { commit: X, artifactHash: ART2 } });
  assert.equal(r.status, "stale");
  assert.match(r.reason, /artifact/);
  // A review never bound to an artifact cannot clear an artifact-bound version (fail closed).
  assert.equal(classifyVerdict({ text: pass(X), reviewed: { commit: X }, current: { commit: X, artifactHash: ART } }).status, "stale");
  // Hash compare is case-insensitive.
  assert.equal(classifyVerdict({ text: pass(X), reviewed: { commit: X, artifactHash: ART.toUpperCase() }, current: { commit: X, artifactHash: ART } }).status, "pass");
});

test("recorded binding commit that disagrees with the verdict line is stale", () => {
  assert.equal(classifyVerdict({ text: pass(X), reviewed: { commit: Y }, current: { commit: X } }).status, "stale");
});

test("a message with no verdict line is unreadable, not fail; the old gate still says noVerdict", () => {
  const text = "I reviewed it and it mostly works.";
  assert.equal(classifyVerdict({ text, current: { commit: X } }).status, "unreadable");
  // A malformed FAIL attempt never clears and is unreadable too.
  const bad = classifyVerdict({ text: "fail: broken", current: { commit: X } });
  assert.equal(bad.status, "unreadable");
  assert.match(bad.reason, /malformed FAIL/);
  assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage: text, tip: X }).code, GATE_EXIT.noVerdict);
});

test("no review on record is unchecked; a plan verdict is stale for a commit", () => {
  for (const text of [undefined, null, "", "  \n"]) assert.equal(classifyVerdict({ text, current: { commit: X } }).status, "unchecked");
  assert.equal(classifyVerdict({ text: pass(X), current: {} }).status, "unchecked");
  assert.equal(classifyVerdict().status, "unchecked");
  assert.equal(classifyVerdict({ text: `PASS 0/0/0 plan:${"c".repeat(64)}`, current: { commit: X } }).status, "stale");
});

test("resolve() decides abbreviations like the gate", () => {
  const short = X.slice(0, 7);
  assert.equal(classifyVerdict({ text: pass(short), current: { commit: X }, resolve: () => Y }).status, "stale");
  assert.equal(classifyVerdict({ text: pass(short), current: { commit: X }, resolve: () => X }).status, "pass");
});

function home(t) {
  const root = path.join(process.env.VS_TEST_TMPDIR || tmpdir());
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(path.join(root, "vs-c1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("registerVersion records the built artifact hash; a rebuild changes it", async (t) => {
  const dir = home(t);
  const opts = { homeDir: path.join(dir, "home") };
  const out = path.join(dir, "dist");
  mkdirSync(path.join(out, "assets"), { recursive: true });
  writeFileSync(path.join(out, "index.html"), "<p>v1</p>");
  writeFileSync(path.join(out, "assets", "a.js"), "1");
  const v1 = await registerVersion({ project: "demo", commit: X, kind: "artifact", runnablePath: out }, opts);
  assert.match(v1.artifactHash, /^[0-9a-f]{64}$/);
  assert.equal(getVersion("demo", v1.versionId, opts).artifactHash, v1.artifactHash);
  assert.equal(hashArtifact(out), v1.artifactHash);
  writeFileSync(path.join(out, "assets", "a.js"), "2");
  const v2 = await registerVersion({ project: "demo", commit: X, kind: "artifact", runnablePath: out }, opts);
  assert.notEqual(v2.artifactHash, v1.artifactHash);
  assert.equal(classifyVerdict({ text: pass(X), reviewed: { commit: X, artifactHash: v1.artifactHash }, current: v2 }).status, "stale");
  assert.equal(classifyVerdict({ text: pass(X), reviewed: { commit: X, artifactHash: v2.artifactHash }, current: v2 }).status, "pass");
  // A single-file artifact hashes its bytes.
  const file = path.join(dir, "game.apk");
  writeFileSync(file, "bytes");
  assert.match(hashArtifact(file), /^[0-9a-f]{64}$/);
});

test("artifactHash: explicit value kept, missing path / worktree kind -> null, bad value refused", async (t) => {
  const dir = home(t);
  const opts = { homeDir: path.join(dir, "home") };
  const explicit = await registerVersion({ project: "demo", commit: X, kind: "ref", artifactHash: ART.toUpperCase() }, opts);
  assert.equal(explicit.artifactHash, ART);
  const missing = await registerVersion({ project: "demo", commit: X, kind: "artifact", runnablePath: path.join(dir, "nope") }, opts);
  assert.equal(missing.artifactHash, null);
  const wt = await registerVersion({ project: "demo", commit: X, kind: "worktree", runnablePath: dir }, opts);
  assert.equal(wt.artifactHash, null);
  await assert.rejects(registerVersion({ project: "demo", commit: X, kind: "ref", artifactHash: "xyz" }, opts), /artifactHash/);
  assert.equal(hashArtifact(path.join(dir, "nope")), null);
});
