// C1 (docs/PLAN_TRY_FIRST_1221.md): typed verdict bound to {commit, artifactHash}, and the artifact hash recorded at registerVersion.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyVerdict, evaluateVerdictGate, GATE_EXIT, VERDICT_STATUS } from "../server/verdict.mjs";
import { getVersion, hashArtifact, isValidCommit, registerVersion, squadArtifactRoots } from "../server/playable-versions.mjs";

const X = "a".repeat(40);
const Y = "b".repeat(40);
const ART = "1".repeat(64);
const ART2 = "2".repeat(64);
const pass = (sha) => `PASS 0/0/1 ${sha}\nlooks good`;
const failMsg = (sha) => `FAIL 1/0/0 ${sha}\nH1 broken`;
const P = "abcdef1" + "0".repeat(33); // shares the 7-char prefix with Q
const Q = "abcdef1" + "f".repeat(33);
// Review M2: every id is resolved; this stands in for `git rev-parse` (unique prefix -> full id, ambiguous/unknown -> null).
const KNOWN = [X, Y, P, Q];
const fakeGit = (sha) => { const hits = KNOWN.filter((f) => f.startsWith(String(sha).toLowerCase())); return hits.length === 1 ? hits[0] : null; };
const cv = (args) => classifyVerdict({ resolve: fakeGit, ...args });
const reviewer = { id: "r1", title: "Review", labels: { profile: "Review - Gemini" } };

test("statuses are the five typed values", () => {
  assert.deepEqual([...VERDICT_STATUS], ["pass", "fail", "unreadable", "stale", "unchecked"]);
});

test("PASS / FAIL bound to the same commit and artifact", () => {
  const b = { commit: X, artifactHash: ART };
  const p = cv({ text: pass(X), reviewed: b, current: b });
  assert.equal(p.status, "pass");
  assert.deepEqual({ commit: p.commit, artifactHash: p.artifactHash }, { commit: X, artifactHash: ART });
  assert.equal(cv({ text: failMsg(X.slice(0, 8)), reviewed: b, current: b, resolve: () => X }).status, "fail");
});

test("a verdict for commit X does not clear a later commit Y (stale)", () => {
  const r = cv({ text: pass(X), reviewed: { commit: X, artifactHash: ART }, current: { commit: Y, artifactHash: ART } });
  assert.equal(r.status, "stale");
  assert.match(r.reason, /commit/);
  // A FAIL on X says nothing about Y either.
  assert.equal(cv({ text: failMsg(X), current: { commit: Y } }).status, "stale");
});

test("a rebuilt artifact on the same commit is stale", () => {
  const r = cv({ text: pass(X), reviewed: { commit: X, artifactHash: ART }, current: { commit: X, artifactHash: ART2 } });
  assert.equal(r.status, "stale");
  assert.match(r.reason, /artifact/);
  // A review never bound to an artifact cannot clear an artifact-bound version (fail closed).
  assert.equal(cv({ text: pass(X), reviewed: { commit: X }, current: { commit: X, artifactHash: ART } }).status, "stale");
  // Hash compare is case-insensitive.
  assert.equal(cv({ text: pass(X), reviewed: { commit: X, artifactHash: ART.toUpperCase() }, current: { commit: X, artifactHash: ART } }).status, "pass");
});

test("recorded binding commit that disagrees with the verdict line is stale", () => {
  assert.equal(cv({ text: pass(X), reviewed: { commit: Y }, current: { commit: X, artifactHash: ART } }).status, "stale");
});

test("a message with no verdict line is unreadable, not fail; the old gate still says noVerdict", () => {
  const text = "I reviewed it and it mostly works.";
  assert.equal(cv({ text, current: { commit: X } }).status, "unreadable");
  // A malformed FAIL attempt never clears and is unreadable too.
  const bad = cv({ text: "fail: broken", current: { commit: X } });
  assert.equal(bad.status, "unreadable");
  assert.match(bad.reason, /malformed FAIL/);
  assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage: text, tip: X }).code, GATE_EXIT.noVerdict);
});

test("no review on record is unchecked; a plan verdict is stale for a commit", () => {
  for (const text of [undefined, null, "", "  \n"]) assert.equal(cv({ text, current: { commit: X } }).status, "unchecked");
  assert.equal(cv({ text: pass(X), current: {} }).status, "unchecked");
  assert.equal(classifyVerdict().status, "unchecked");
  assert.equal(cv({ text: `PASS 0/0/0 plan:${"c".repeat(64)}`, current: { commit: X } }).status, "stale");
});

test("resolve() decides abbreviations like the gate", () => {
  const short = X.slice(0, 7);
  const cur = { commit: X, artifactHash: ART };
  // A resolver answer that is not an extension of the abbreviation proves nothing: unchecked.
  assert.equal(cv({ text: pass(short), reviewed: cur, current: cur, resolve: () => Y }).status, "unchecked");
  assert.equal(cv({ text: pass(short), reviewed: cur, current: cur, resolve: () => X }).status, "pass");
});

test("H1: missing or malformed digests never pass; a hashless current is unchecked (no artifact identity)", () => {
  const bad = "zz".repeat(32);
  // Hashless current never clears, whatever it claims (Hub49: commitOnly pass removed).
  for (const current of [{ commit: X }, { commit: X, kind: "worktree" }, { commit: X, kind: "ref" },
    { commit: X, kind: "worktree", commitOnly: true }, { commit: X, kind: "artifact", commitOnly: true }]) {
    const r = cv({ text: pass(X), reviewed: { commit: X }, current });
    assert.equal(r.status, "unchecked");
    assert.match(r.reason, /no artifact identity/);
    // Even with a valid reviewed digest on record.
    assert.equal(cv({ text: pass(X), reviewed: { commit: X, artifactHash: ART }, current }).status, "unchecked");
  }
  // A FAIL on a hashless current is unchecked too (no identity to bind it to).
  assert.equal(cv({ text: failMsg(X), reviewed: { commit: X }, current: { commit: X } }).status, "unchecked");
  // Both malformed and equal: never pass.
  assert.notEqual(cv({ text: pass(X), reviewed: { commit: X, artifactHash: bad }, current: { commit: X, artifactHash: bad } }).status, "pass");
  assert.notEqual(cv({ text: pass(X), reviewed: { commit: X, artifactHash: "abc" }, current: { commit: X, artifactHash: "abc" } }).status, "pass");
  // Malformed reviewed digest against a valid current: stale.
  assert.equal(cv({ text: pass(X), reviewed: { commit: X, artifactHash: bad }, current: { commit: X, artifactHash: ART } }).status, "stale");
  // Matching valid digests on both sides: the only pass.
  assert.equal(cv({ text: pass(X), reviewed: { commit: X, artifactHash: ART }, current: { commit: X, artifactHash: ART } }).status, "pass");
});

test("H2: abbreviations are resolved to full ids; verdict, recorded and current must be one commit", () => {
  const b = (c) => ({ commit: c, artifactHash: ART });
  // Recorded binding is a different full commit that only shares the verdict's short prefix: stale, never pass.
  assert.equal(cv({ text: pass(P.slice(0, 7)), reviewed: b(Q), current: b(P), resolve: () => P }).status, "stale");
  assert.equal(cv({ text: pass(P), reviewed: b(Q), current: b(P) }).status, "stale");
  // Short verdict that is ambiguous (P/Q) or has no resolver: unchecked (cannot prove it names this commit).
  assert.equal(cv({ text: pass(P.slice(0, 7)), reviewed: b(P), current: b(P) }).status, "unchecked");
  assert.equal(cv({ text: pass(P.slice(0, 8)), reviewed: b(P), current: b(P), resolve: undefined }).status, "unchecked");
  // Resolver throws / returns garbage / returns a non-matching full id.
  assert.equal(cv({ text: pass(P.slice(0, 7)), reviewed: b(P), current: b(P), resolve: () => { throw new Error("x"); } }).status, "unchecked");
  assert.equal(cv({ text: pass(P.slice(0, 7)), reviewed: b(P), current: b(P), resolve: () => "abcdef1" }).status, "unchecked");
  assert.equal(cv({ text: pass(P.slice(0, 7)), reviewed: b(P), current: b(P), resolve: (s) => (s.length < 40 ? Q : s) }).status, "stale");
  // Short recorded commit and short current commit also need resolution.
  assert.equal(cv({ text: pass(P), reviewed: b(P.slice(0, 8)), current: b(P), resolve: undefined }).status, "unchecked");
  assert.equal(cv({ text: pass(P), reviewed: b(P), current: b(P.slice(0, 8)), resolve: undefined }).status, "unchecked");
  assert.equal(cv({ text: pass(P), reviewed: b(P.slice(0, 8)), current: b(P.slice(0, 9)), resolve: () => P }).status, "pass");
  // No recorded review commit: unchecked.
  assert.equal(cv({ text: pass(P), reviewed: { artifactHash: ART }, current: b(P) }).status, "unchecked");
  // Full ids everywhere and matching: pass.
  assert.equal(cv({ text: pass(P), reviewed: b(P), current: b(P) }).status, "pass");
});

test("M2: a 40-hex id is not assumed full; it is always resolved (SHA-256 repos)", () => {
  const A64 = "ab".repeat(32);
  const B64 = A64.slice(0, 40) + "c".repeat(24); // shares the 40-hex prefix with A64
  const b = (c) => ({ commit: c, artifactHash: ART });
  const forty = A64.slice(0, 40);
  // No resolver: even a 40-hex id is unchecked, never pass.
  assert.equal(classifyVerdict({ text: pass(X), reviewed: b(X), current: b(X) }).status, "unchecked");
  // SHA-256 repo: the 40-hex verdict resolves to the current 64-hex commit -> pass; to another commit -> stale.
  assert.equal(classifyVerdict({ text: pass(forty), reviewed: b(A64), current: b(A64), resolve: () => A64 }).status, "pass");
  assert.equal(classifyVerdict({ text: pass(forty), reviewed: b(A64), current: b(A64),
    resolve: (s) => (s === forty ? B64 : s) }).status, "stale");
  // 40-hex recorded and current that the repo cannot resolve (ambiguous/unknown): unchecked.
  assert.equal(classifyVerdict({ text: pass(forty), reviewed: b(forty), current: b(forty), resolve: () => null }).status, "unchecked");
  // A resolver that rewrites a full id to something else is not trusted: unchecked.
  assert.equal(classifyVerdict({ text: pass(X), reviewed: b(X), current: b(X), resolve: () => Y }).status, "unchecked");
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
  const opts = { homeDir: path.join(dir, "home"), artifactRoots: [dir] };
  const out = path.join(dir, "demo", "dist");
  mkdirSync(path.join(out, "assets"), { recursive: true });
  writeFileSync(path.join(out, "index.html"), "<p>v1</p>");
  writeFileSync(path.join(out, "assets", "a.js"), "1");
  const v1 = await registerVersion({ project: "demo", commit: X, kind: "artifact", runnablePath: out }, opts);
  assert.match(v1.artifactHash, /^[0-9a-f]{64}$/);
  assert.equal(getVersion("demo", v1.versionId, opts).artifactHash, v1.artifactHash);
  assert.equal(hashArtifact(out, { roots: [dir] }), v1.artifactHash);
  writeFileSync(path.join(out, "assets", "a.js"), "2");
  const v2 = await registerVersion({ project: "demo", commit: X, kind: "artifact", runnablePath: out }, opts);
  assert.notEqual(v2.artifactHash, v1.artifactHash);
  assert.equal(cv({ text: pass(X), reviewed: { commit: X, artifactHash: v1.artifactHash }, current: v2 }).status, "stale");
  assert.equal(cv({ text: pass(X), reviewed: { commit: X, artifactHash: v2.artifactHash }, current: v2 }).status, "pass");
  // A single-file artifact hashes its bytes.
  const file = path.join(dir, "game.apk");
  writeFileSync(file, "bytes");
  assert.match(hashArtifact(file, { roots: [dir] }), /^[0-9a-f]{64}$/);
});

test("artifactHash: missing path / worktree kind -> null, bad value refused", async (t) => {
  const dir = home(t);
  const opts = { homeDir: path.join(dir, "home"), artifactRoots: [dir] };
  const missing = await registerVersion({ project: "demo", commit: X, kind: "artifact", runnablePath: path.join(dir, "nope") }, opts);
  assert.equal(missing.artifactHash, null);
  const wt = await registerVersion({ project: "demo", commit: X, kind: "worktree", runnablePath: dir }, opts);
  assert.equal(wt.artifactHash, null);
  await assert.rejects(registerVersion({ project: "demo", commit: X, kind: "ref", artifactHash: "xyz" }, opts), /artifactHash/);
  assert.equal(hashArtifact(path.join(dir, "nope"), { roots: [dir] }), null);
});

test("H3: a caller-supplied digest is never trusted; it must match the derived bytes", async (t) => {
  const dir = home(t);
  const opts = { homeDir: path.join(dir, "home"), artifactRoots: [dir] };
  // A ref/worktree has no bytes to derive from: a supplied digest is refused, not recorded.
  await assert.rejects(registerVersion({ project: "demo", commit: X, kind: "ref", artifactHash: ART }, opts), /artifactHash/);
  await assert.rejects(registerVersion({ project: "demo", commit: X, kind: "worktree", runnablePath: dir, artifactHash: ART }, opts), /artifactHash/);
  const out = path.join(dir, "demo", "dist");
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, "index.html"), "v1");
  // An artifact build with a forged digest is refused; the matching digest (any case) is accepted and equals the derived one.
  await assert.rejects(registerVersion({ project: "demo", commit: X, kind: "artifact", runnablePath: out, artifactHash: ART }, opts), /artifactHash/);
  const real = hashArtifact(out, { roots: [dir] });
  const ok = await registerVersion({ project: "demo", commit: X, kind: "artifact", runnablePath: out, artifactHash: real.toUpperCase() }, opts);
  assert.equal(ok.artifactHash, real);
  // An unreadable artifact path cannot be vouched for by a supplied digest either.
  await assert.rejects(registerVersion({ project: "demo", commit: X, kind: "artifact", runnablePath: path.join(dir, "nope"), artifactHash: ART }, opts), /artifactHash/);
});

test("H4: hashing is confined to the artifact roots and never follows links", { skip: process.platform === "win32" && "symlinks need privilege" }, (t) => {
  const dir = home(t);
  const root = path.join(dir, "root");
  const outside = path.join(dir, "outside");
  mkdirSync(path.join(root, "dist"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(path.join(root, "dist", "index.html"), "in");
  writeFileSync(path.join(outside, "secret.txt"), "secret");
  const roots = [root];
  assert.match(hashArtifact(path.join(root, "dist"), { roots }), /^[0-9a-f]{64}$/);
  // Outside every root (file or dir), relative paths, and `..` escapes: refused.
  assert.equal(hashArtifact(path.join(outside, "secret.txt"), { roots }), null);
  assert.equal(hashArtifact(outside, { roots }), null);
  assert.equal(hashArtifact(path.join(root, "..", "outside"), { roots }), null);
  assert.equal(hashArtifact("dist", { roots }), null);
  assert.equal(hashArtifact(root, { roots }), null); // the root itself is not an artifact
  assert.equal(hashArtifact(path.join(root, "dist"), { roots: [] }), null);
  // A parent symlink inside the root pointing outside: the real location is outside, refused.
  symlinkSync(outside, path.join(root, "link"));
  assert.equal(hashArtifact(path.join(root, "link", "secret.txt"), { roots }), null);
  assert.equal(hashArtifact(path.join(root, "link"), { roots }), null);
  // A top-level symlink to a file inside the root is refused too (never followed).
  symlinkSync(path.join(root, "dist", "index.html"), path.join(root, "f-link"));
  assert.equal(hashArtifact(path.join(root, "f-link"), { roots }), null);
  // A link inside the tree is hashed as its target string, not followed: moving the outside file's bytes changes nothing.
  symlinkSync(path.join(outside, "secret.txt"), path.join(root, "dist", "leak"));
  const before = hashArtifact(path.join(root, "dist"), { roots });
  writeFileSync(path.join(outside, "secret.txt"), "changed");
  assert.equal(hashArtifact(path.join(root, "dist"), { roots }), before);
  // A root that is itself reached through a symlink is realpath'd: the same tree hashes the same way.
  symlinkSync(root, path.join(dir, "root-alias"));
  assert.equal(hashArtifact(path.join(root, "dist"), { roots: [path.join(dir, "root-alias")] }), before);
  renameSync(path.join(root, "dist", "leak"), path.join(root, "dist", "leak2"));
  assert.notEqual(hashArtifact(path.join(root, "dist"), { roots }), before);
});

test("H2: root or target swapped to a symlink mid-walk is refused", { skip: process.platform === "win32" && "symlinks need privilege" }, (t) => {
  const dir = home(t);
  const build = () => {
    const root = path.join(dir, `root-${Math.random().toString(36).slice(2)}`);
    mkdirSync(path.join(root, "dist", "sub"), { recursive: true });
    writeFileSync(path.join(root, "dist", "index.html"), "in");
    writeFileSync(path.join(root, "dist", "sub", "a.js"), "a");
    return root;
  };
  const swap = (p) => { renameSync(p, `${p}-old`); symlinkSync(`${p}-old`, p); };
  // Control: the seam alone changes nothing.
  const ok = build();
  assert.match(hashArtifact(path.join(ok, "dist"), { roots: [ok], onDirDone: () => {} }), /^[0-9a-f]{64}$/);
  // The allowed root is swapped for a symlink after a leaf directory is hashed: refused.
  const r1 = build();
  let fired1 = false;
  const h1 = hashArtifact(path.join(r1, "dist"), { roots: [r1], onDirDone: (d) => {
    if (!fired1 && d.endsWith(`${path.sep}sub`)) { fired1 = true; swap(r1); }
  } });
  assert.equal(fired1, true);
  assert.equal(h1, null);
  // The target itself is swapped for a symlink once the walk finishes: refused.
  const r2 = build();
  const target = path.join(r2, "dist");
  let fired2 = false;
  const h2 = hashArtifact(target, { roots: [r2], onDirDone: (d) => {
    if (!fired2 && d === target) { fired2 = true; swap(target); }
  } });
  assert.equal(fired2, true);
  assert.equal(h2, null);
});

test("H4: registerVersion refuses to hash outside its artifact roots", async (t) => {
  const dir = home(t);
  const out = path.join(dir, "dist");
  mkdirSync(out);
  writeFileSync(path.join(out, "index.html"), "x");
  const v = await registerVersion({ project: "demo", commit: X, kind: "artifact", runnablePath: out },
    { homeDir: path.join(dir, "home"), artifactRoots: [path.join(dir, "elsewhere")] });
  assert.equal(v.artifactHash, null);
});

test("Review H1: file and directory digests are domain-separated and entries are length-prefixed", (t) => {
  const dir = home(t);
  const roots = [dir];
  // Under the old encoding a directory holding only an empty subdir "x" hashed the preimage "d\0x\0"; a file with those bytes
  // hashed the same preimage, so a FAIL/PASS for one could clear the other at the same commit.
  mkdirSync(path.join(dir, "tree", "x"), { recursive: true });
  writeFileSync(path.join(dir, "blob"), "d\0x\0");
  const tree = hashArtifact(path.join(dir, "tree"), { roots });
  const blob = hashArtifact(path.join(dir, "blob"), { roots });
  assert.match(tree, /^[0-9a-f]{64}$/);
  assert.match(blob, /^[0-9a-f]{64}$/);
  assert.notEqual(tree, blob);
  assert.notEqual(blob, createHash("sha256").update("d\0x\0").digest("hex")); // tagged, not the raw bytes digest
  assert.notEqual(tree, createHash("sha256").update("d\0x\0").digest("hex"));
  // An empty file and an empty directory differ too.
  mkdirSync(path.join(dir, "empty-dir"));
  writeFileSync(path.join(dir, "empty-file"), "");
  assert.notEqual(hashArtifact(path.join(dir, "empty-dir"), { roots }), hashArtifact(path.join(dir, "empty-file"), { roots }));
});

test("Review M1: registerVersion hashes only under the registering Squad's own managed folder", async (t) => {
  const dir = home(t);
  const scratch = path.join(dir, "scratch");
  const worktrees = path.join(dir, "worktrees");
  const opts = { homeDir: path.join(dir, "home"), artifactRoots: [scratch, worktrees] };
  const own = path.join(scratch, "Alpha", "unit", "dist");
  const other = path.join(worktrees, "Beta", "unit", "dist");
  for (const d of [own, other]) { mkdirSync(d, { recursive: true }); writeFileSync(path.join(d, "index.html"), "x"); }
  // Squad ids are case-insensitive: "alpha" may hash its own "Alpha" folder.
  const mine = await registerVersion({ project: "alpha", commit: X, kind: "artifact", runnablePath: own }, opts);
  assert.match(mine.artifactHash, /^[0-9a-f]{64}$/);
  // Another Squad's path under the same shared managed root is refused (no digest -> never clears).
  const theirs = await registerVersion({ project: "alpha", commit: X, kind: "artifact", runnablePath: other }, opts);
  assert.equal(theirs.artifactHash, null);
  // A supplied digest for a cross-Squad path is refused outright.
  const real = hashArtifact(other, { roots: [worktrees] });
  await assert.rejects(registerVersion({ project: "alpha", commit: X, kind: "artifact", runnablePath: other, artifactHash: real }, opts), /artifactHash/);
  // The Squad's own registration of that path works.
  assert.equal((await registerVersion({ project: "Beta", commit: X, kind: "artifact", runnablePath: other }, opts)).artifactHash, real);
  // Root list is per-Squad; missing bases and traversal slugs allow nothing.
  assert.deepEqual(squadArtifactRoots("alpha", [scratch, worktrees]), [path.join(realpathSync.native(scratch), "Alpha")]);
  assert.deepEqual(squadArtifactRoots("Gamma", [scratch, worktrees]), []);
  assert.deepEqual(squadArtifactRoots("../Beta", [scratch, worktrees]), []);
  assert.deepEqual(squadArtifactRoots("alpha", [path.join(dir, "missing")]), []);
});

test("Review H1 (rn-65c21398d0f3): a symlinked Squad root is refused", { skip: process.platform === "win32" && "symlinks need privilege" }, async (t) => {
  const dir = home(t);
  const scratch = path.join(dir, "scratch");
  const opts = { homeDir: path.join(dir, "home"), artifactRoots: [scratch] };
  const beta = path.join(scratch, "Beta", "unit", "dist");
  const outside = path.join(dir, "outside", "unit", "dist");
  for (const d of [beta, outside]) { mkdirSync(d, { recursive: true }); writeFileSync(path.join(d, "index.html"), "x"); }
  // "Alpha" at the Squad root is a link to another Squad's folder: not an Alpha root, and Alpha can't hash through it.
  symlinkSync(path.join(scratch, "Beta"), path.join(scratch, "Alpha"));
  assert.deepEqual(squadArtifactRoots("alpha", [scratch]), []);
  const viaLink = await registerVersion({ project: "alpha", commit: X, kind: "artifact", runnablePath: path.join(scratch, "Alpha", "unit", "dist") }, opts);
  assert.equal(viaLink.artifactHash, null);
  const direct = await registerVersion({ project: "alpha", commit: X, kind: "artifact", runnablePath: beta }, opts);
  assert.equal(direct.artifactHash, null);
  // "Gamma" links outside the managed base entirely: refused too.
  symlinkSync(path.join(dir, "outside"), path.join(scratch, "Gamma"));
  assert.deepEqual(squadArtifactRoots("gamma", [scratch]), []);
  const out = await registerVersion({ project: "gamma", commit: X, kind: "artifact", runnablePath: path.join(scratch, "Gamma", "unit", "dist") }, opts);
  assert.equal(out.artifactHash, null);
  // Control: the real Beta folder still counts for Beta, and a base reached via a symlink is realpath'd.
  const realBeta = path.join(realpathSync.native(scratch), "Beta");
  assert.deepEqual(squadArtifactRoots("beta", [scratch]), [realBeta]);
  symlinkSync(scratch, path.join(dir, "scratch-alias"));
  assert.deepEqual(squadArtifactRoots("beta", [path.join(dir, "scratch-alias")]), [realBeta]);
  assert.match((await registerVersion({ project: "Beta", commit: X, kind: "artifact", runnablePath: beta }, opts)).artifactHash, /^[0-9a-f]{64}$/);
});

test("Review H2 (rn-65c21398d0f3): raw name bytes are hashed, not their UTF-8 decoding",
  { skip: process.platform !== "linux" && "win32/mac filesystems require Unicode names, so non-UTF-8 bytes can't exist" }, (t) => {
  const dir = home(t);
  const mk = (tag, nameBytes) => {
    const tree = path.join(dir, tag);
    mkdirSync(tree);
    writeFileSync(Buffer.concat([Buffer.from(tree + path.sep), nameBytes]), "same");
    return tree;
  };
  // 0xff and 0xfe are both invalid UTF-8 and both decode to U+FFFD.
  const a = mk("a", Buffer.from([0x66, 0xff]));
  const b = mk("b", Buffer.from([0x66, 0xfe]));
  assert.equal(Buffer.from([0x66, 0xff]).toString("utf8"), Buffer.from([0x66, 0xfe]).toString("utf8"));
  const ha = hashArtifact(a, { roots: [dir] });
  const hb = hashArtifact(b, { roots: [dir] });
  assert.match(ha, /^[0-9a-f]{64}$/);
  assert.match(hb, /^[0-9a-f]{64}$/);
  assert.notEqual(ha, hb);
  // Same bytes in another tree hash identically (deterministic), and a nested non-UTF-8 directory is walked by Buffer path.
  assert.equal(hashArtifact(mk("a2", Buffer.from([0x66, 0xff])), { roots: [dir] }), ha);
  const nested = path.join(dir, "n");
  const sub = Buffer.concat([Buffer.from(nested + path.sep), Buffer.from([0xc3, 0x28])]);
  mkdirSync(sub, { recursive: true });
  writeFileSync(Buffer.concat([sub, Buffer.from(path.sep + "x")]), "1");
  const h1 = hashArtifact(nested, { roots: [dir] });
  assert.match(h1, /^[0-9a-f]{64}$/);
  writeFileSync(Buffer.concat([sub, Buffer.from(path.sep + "x")]), "2");
  assert.notEqual(hashArtifact(nested, { roots: [dir] }), h1);
});

test("NEW-CLASS L (rn-65c21398d0f3): full 64-char SHA-256 object ids are accepted", async (t) => {
  const dir = home(t);
  const opts = { homeDir: path.join(dir, "home"), artifactRoots: [dir] };
  const sha256Id = "c".repeat(64);
  assert.equal(isValidCommit(sha256Id), true);
  assert.equal(isValidCommit("C".repeat(64)), true);
  assert.equal(isValidCommit(X), true);
  for (const bad of ["c".repeat(41), "c".repeat(63), "c".repeat(65), "g".repeat(64)]) assert.equal(isValidCommit(bad), false);
  const v = await registerVersion({ project: "demo", commit: sha256Id.toUpperCase(), kind: "ref" }, opts);
  assert.equal(v.commit, sha256Id);
  await assert.rejects(registerVersion({ project: "demo", commit: "c".repeat(63), kind: "ref" }, opts), /7–40 or 64/);
});
