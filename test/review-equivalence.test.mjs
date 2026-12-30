// idea-2834 (1219A C2): a review still covers a tip after a fast-forward or a clean upstream merge, fail closed otherwise.
// Replay-style fixtures for the two 12-18 cases Hubs overrode by hand (onechat-b8, mod-grok-review-row2), then the refusals.
import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalUnitDiff, reviewAliases, reviewCoversTip, reviewPatchEquivalent } from "../server/review-equivalence.mjs";
import { coverAliases, readRecordedVerdicts } from "../server/push-guard.mjs";
import { evaluateMergeVerdicts } from "../server/verdict.mjs";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|VS_)/.test(k))),
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "false", GIT_CONFIG_KEY_1: "core.autocrlf", GIT_CONFIG_VALUE_1: "false",
};

const lines = (n, tag = "") => Array.from({ length: n }, (_, i) => `line ${i + 1}${tag}`);

function repo() {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "vs-review-eq-"));
  dirs.push(cwd);
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd, env: ENV, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")}\n${r.stderr}`);
    return r.stdout.trim();
  };
  const write = (file, content) => writeFileSync(path.join(cwd, file), Array.isArray(content) ? content.join("\n") + "\n" : content);
  const edit = (file, n, text) => {
    const cur = spawnSync("git", ["show", `HEAD:${file}`], { cwd, encoding: "utf8" }).stdout.split("\n").slice(0, -1);
    cur[n - 1] = text;
    write(file, cur);
  };
  const commit = (msg) => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  const mergeIn = (ref, msg) => {
    git("merge", "-q", "--no-ff", "-m", msg, ref);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "master");
  write("a.txt", lines(40));
  write("s.txt", lines(5, " s"));
  commit("base");
  const covers = (reviewed, candidate, upstream, base = "") => reviewCoversTip({ reviewed, candidate, upstream, base, cwd });
  return { cwd, git, write, edit, commit, mergeIn, covers };
}

/** The onechat-b8 shape: the reviewed commit R is itself `Merge origin/master into <unit>` (4d26bf54); upstream then moved
 * twice and both catch-up merges landed on top (fc834abe, cbb56405), with upstream editing the unit's own file far from its
 * hunk. Returns the fixture plus R, C, U. */
function onechatShape() {
  const f = repo();
  f.git("checkout", "-q", "-b", "unit");
  f.edit("a.txt", 30, "line 30 unit");
  f.write("new.txt", "unit file\n");
  f.commit("unit work");
  f.git("checkout", "-q", "master");
  f.edit("a.txt", 2, "line 2 up1");
  f.write("up1.txt", "up1\n");
  f.commit("upstream 1");
  f.git("checkout", "-q", "unit");
  const R = f.mergeIn("master", "Merge origin/master into unit");
  f.git("checkout", "-q", "master");
  f.edit("s.txt", 1, "line 1 s up2");
  f.commit("upstream 2");
  f.git("checkout", "-q", "unit");
  f.mergeIn("master", "Merge origin/master into unit");
  f.git("checkout", "-q", "master");
  f.edit("a.txt", 10, "line 10 up3");
  const U = f.commit("upstream 3");
  f.git("checkout", "-q", "unit");
  const C = f.mergeIn("master", "Merge origin/master into unit");
  return { ...f, R, C, U };
}

/** The mod-grok-review-row2 shape: R is a single unit commit (58b79666); C = upstream merged into it (9fcf45f3), no file
 * overlap; the Hub then merged C into master (800d095e), whose first parent is the upstream. */
function grokRowShape() {
  const f = repo();
  f.git("checkout", "-q", "-b", "unit");
  f.write("grok.txt", "grok row\n");
  f.edit("s.txt", 3, "line 3 s unit");
  const R = f.commit("Update Grok Build Review fixtures");
  f.git("checkout", "-q", "master");
  f.write("b8.txt", "b8\n");
  f.edit("a.txt", 20, "line 20 b8");
  const U = f.commit("B8 upstream");
  f.git("checkout", "-q", "unit");
  const C = f.mergeIn("master", "Merge origin/master into unit");
  return { ...f, R, C, U };
}

test("replay onechat-b8 (rn-1309adbfb2ec 4d26bf54 -> cbb56405): a merge-commit review covers two later upstream merges", () => {
  const { covers, R, C, U, cwd } = onechatShape();
  assert.deepEqual(covers(R, C, U), { ok: true, path: "unit-diff", reason: "" });
  // The non-merge unit commit under R carries the same unit diff, so it covers C too; a range from the old base is fine.
  const aliases = reviewAliases({ tip: C, upstream: U, cwd });
  assert.equal(aliases.length, 3, "two catch-up merges (R included) and the unit commit");
  assert.equal(aliases[1], R);
  for (const a of aliases) assert.equal(covers(a, C, U).ok, true, a);
  const root = spawnSync("git", ["rev-list", "--max-parents=0", "HEAD"], { cwd, encoding: "utf8" }).stdout.trim();
  assert.equal(covers(R, C, U, root.slice(0, 8)).ok, true, "a range from below the unit's base covers the whole unit");
});

test("replay mod-grok-review-row2 (rn-86f0bec596e2 58b79666 -> 9fcf45f3): the Hub merge's master side is the upstream", () => {
  const { covers, R, C, U, git, mergeIn } = grokRowShape();
  assert.deepEqual(covers(R, C, U), { ok: true, path: "unit-diff", reason: "" });
  git("checkout", "-q", "master");
  const hubMerge = mergeIn("unit", "Merge unit: Grok row (@mod)");
  const [upstream, tip] = git("rev-list", "--parents", "-n1", hubMerge).split(" ").slice(1);
  assert.equal(tip, C);
  assert.equal(covers(R, tip, upstream).ok, true);
});

test("git < 2.40 (no merge-tree --merge-base) reads the clean-upstream-merge path as stale, never as covered", () => {
  const { R, C, U, cwd } = grokRowShape();
  const real = (args, dir) => {
    const r = spawnSync("git", args, { cwd: dir, env: ENV, encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  };
  // What an older git does with `merge-tree --write-tree --merge-base`: usage error, exit 129.
  const oldGit = (args, dir) => {
    if (args[0] === "merge-tree") throw new Error("error: unknown option `merge-base'\nusage: git merge-tree [--write-tree] ...");
    return real(args, dir);
  };
  assert.equal(reviewCoversTip({ reviewed: R, candidate: C, upstream: U, cwd, git: real }).ok, true, "control: the same shape covers on a real git");
  const res = reviewCoversTip({ reviewed: R, candidate: C, upstream: U, cwd, git: oldGit });
  assert.equal(res.ok, false);
  assert.match(res.reason, /does not replay cleanly/);
  // A pre-2.38 git that silently accepts the args but prints no tree is stale too.
  const noTree = (args, dir) => (args[0] === "merge-tree" ? "" : real(args, dir));
  assert.equal(reviewCoversTip({ reviewed: R, candidate: C, upstream: U, cwd, git: noTree }).ok, false);
});

test("push-guard recorded(tip): a recorded PASS on the reviewed commit passes the merged tip without an override", () => {
  for (const shape of [onechatShape, grokRowShape]) {
    const { cwd, R, C, U } = shape();
    const entries = [{ ts: "2026-12-18T22:22:12.552Z", type: "done", verdict: { reviewer: "rn-r", line: `PASS 0/0/0 ${R.slice(0, 8)}` } }];
    const byTip = new Map([[C, []], ...reviewAliases({ tip: C, upstream: U, cwd }).map((a) => [a, a === R ? entries : []])]);
    const aliases = coverAliases({ upstreams: new Map([[C, U]]), cwd });
    const recorded = readRecordedVerdicts({ tips: [C], byTip, aliases });
    const res = evaluateMergeVerdicts({ merges: [{ sha: "", subject: "Merge unit-x (@bug)", tip: C }], recorded });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.passed[0].coveredFrom, R);
    assert.equal(readRecordedVerdicts({ tips: [C], byTip })(C), null, "no aliases: exact tips only, as before");
    // A FAIL on the covered commit still refuses.
    const failed = new Map([...byTip].map(([k, v]) => [k, k === R ? [{ type: "done", verdict: { reviewer: "rn-r", line: `FAIL 0/1/0 ${R.slice(0, 8)}` } }] : v]));
    assert.equal(readRecordedVerdicts({ tips: [C], byTip: failed, aliases })(C).verdict, "FAIL");
  }
});

test("review M1: a newer FAIL on any alias counts whatever range its line names; an older PASS never outranks it", () => {
  const { cwd, R, C, U } = onechatShape();
  const aliases = coverAliases({ upstreams: new Map([[C, U]]), cwd });
  const [, , unit] = reviewAliases({ tip: C, upstream: U, cwd });
  const parent = spawnSync("git", ["rev-parse", `${R}^1`], { cwd, encoding: "utf8" }).stdout.trim();
  assert.equal(parent, unit, "R's first parent is the unit commit");
  const pass = { ts: "2026-12-18T10:00:00.000Z", type: "done", verdict: { reviewer: "rn-a", line: `PASS 0/0/0 ${unit.slice(0, 8)}` } };
  // `<parent>..<merge>`: the range's base is not under R's merge base with upstream, so covers(base) alone says no.
  const fail = { ts: "2026-12-18T11:00:00.000Z", type: "done", verdict: { reviewer: "rn-b", line: `FAIL 1/0/0 ${parent.slice(0, 8)}..${R.slice(0, 8)}` } };
  assert.equal(aliases.get(C).find((a) => a.alias === R).covers(parent.slice(0, 8)), false, "precondition: the range does not cover");
  const byTip = (failOn) => new Map([[C, []], ...reviewAliases({ tip: C, upstream: U, cwd }).map((a) => [a, [...(a === unit ? [pass] : []), ...(a === failOn ? [fail] : [])]])]);
  const control = readRecordedVerdicts({ tips: [C], byTip: byTip(null), aliases })(C);
  assert.equal(control.verdict, "PASS", "control: the PASS on the unit commit covers C");
  const r = readRecordedVerdicts({ tips: [C], byTip: byTip(R), aliases })(C);
  assert.equal(r.verdict, "FAIL");
  assert.equal(r.coveredFrom, R);
  const res = evaluateMergeVerdicts({ merges: [{ sha: "", subject: "Merge unit-x (@bug)", tip: C }], recorded: readRecordedVerdicts({ tips: [C], byTip: byTip(R), aliases }) });
  assert.equal(res.ok, false);
  assert.equal(res.refused[0].reason, "fail");
});

test("path tree: a fast-forward to an empty commit keeps the reviewed tree and needs no upstream", () => {
  const f = repo();
  const R = f.commit("unit");
  const C = f.commit("empty follow-up");
  assert.deepEqual(f.covers(R, R, ""), { ok: true, path: "same", reason: "" });
  assert.deepEqual(f.covers(R, C, ""), { ok: true, path: "tree", reason: "" });
  const C2 = f.commit("second empty follow-up");
  const C3 = f.commit("third empty follow-up");
  assert.deepEqual(f.covers(R, C2, ""), { ok: true, path: "tree", reason: "" });
  assert.deepEqual(f.covers(R, C3, ""), { ok: true, path: "tree", reason: "" });
});

test("idea-2969: path tree rejects intervening commits with different trees (commit+revert, multi-step chain, side-branch merge)", () => {
  // 1. Commit + revert on top of R: endpoint trees match, but intervening commit differs.
  {
    const f = repo();
    f.git("checkout", "-q", "-b", "unit");
    f.write("u.txt", "u\n");
    const R = f.commit("unit");
    f.git("checkout", "-q", "master");
    const U = f.git("rev-parse", "HEAD");
    f.git("checkout", "-q", "unit");
    f.write("sneaky.txt", "sneaky\n");
    const X = f.commit("sneaky change");
    f.git("revert", "--no-edit", X);
    const C = f.git("rev-parse", "HEAD");
    assert.equal(f.git("rev-parse", `${R}^{tree}`), f.git("rev-parse", `${C}^{tree}`), "precondition: equal endpoint trees");
    const withoutUp = f.covers(R, C, "");
    assert.equal(withoutUp.ok, false);
    assert.match(withoutUp.reason, /intervening commit trees differ/);
    const withUp = f.covers(R, C, U);
    assert.equal(withUp.ok, false);
    assert.match(withUp.reason, /not an upstream merge/);
  }
  // 2. Multi-step chain (3+ commits) with empty commits around an intervening tree change.
  {
    const f = repo();
    f.write("u.txt", "u\n");
    const R = f.commit("unit");
    f.commit("empty 1");
    f.write("temp.txt", "temp\n");
    const X = f.commit("intervening change");
    f.commit("empty 2");
    f.git("revert", "--no-edit", X);
    const C = f.commit("empty 3");
    assert.equal(f.git("rev-parse", `${R}^{tree}`), f.git("rev-parse", `${C}^{tree}`), "precondition: equal endpoint trees");
    const r = f.covers(R, C, "");
    assert.equal(r.ok, false);
    assert.match(r.reason, /intervening commit trees differ/);
  }
  // 3. Side-branch merge whose intervening commit changed a tree (merged back with equal endpoint tree).
  {
    const f = repo();
    f.git("checkout", "-q", "-b", "unit");
    f.write("u.txt", "u\n");
    const R = f.commit("unit");
    f.git("checkout", "-q", "master");
    const U = f.git("rev-parse", "HEAD");
    f.git("checkout", "-q", "-b", "side", R);
    f.write("evil.txt", "evil\n");
    f.commit("side add");
    f.git("rm", "-q", "evil.txt");
    f.commit("side remove");
    f.git("checkout", "-q", "unit");
    const C = f.mergeIn("side", "merge side");
    assert.equal(f.git("rev-parse", `${R}^{tree}`), f.git("rev-parse", `${C}^{tree}`), "precondition: equal endpoint trees");
    assert.equal(f.covers(R, C, "").ok, false);
    const withUp = f.covers(R, C, U);
    assert.equal(withUp.ok, false);
    assert.match(withUp.reason, /not an upstream merge/);
  }
  // 4. Legitimate upstream merge whose net upstream change is empty (commit+revert on upstream):
  // path "tree" does not accept intervening non-R trees, so it falls through to "unit-diff" when upstream is verified.
  {
    const f = repo();
    f.git("checkout", "-q", "-b", "unit");
    f.write("u.txt", "u\n");
    const R = f.commit("unit");
    f.git("checkout", "-q", "master");
    f.write("up.txt", "up\n");
    const U1 = f.commit("upstream add");
    f.git("revert", "--no-edit", U1);
    const U = f.git("rev-parse", "HEAD");
    f.git("checkout", "-q", "unit");
    const C = f.mergeIn("master", "Merge origin/master into unit");
    assert.equal(f.git("rev-parse", `${R}^{tree}`), f.git("rev-parse", `${C}^{tree}`), "precondition: equal endpoint trees");
    assert.equal(f.covers(R, C, "").ok, false, "without verified upstream, intervening trees fail closed");
    assert.deepEqual(f.covers(R, C, U), { ok: true, path: "unit-diff", reason: "" });
  }
});

test("idea-2969 H1: unit-diff rejects an intermediate merge that introduces an unreviewed change reverted before C or merges a non-upstream branch", () => {
  // 1. Intermediate evil merge M1 adds an unreviewed file, then M2 (= C) merges U2 and removes it so C's final tree matches.
  {
    const f = repo();
    f.git("checkout", "-q", "-b", "unit");
    f.write("u.txt", "u\n");
    const R = f.commit("unit");
    f.git("checkout", "-q", "master");
    f.write("up1.txt", "up1\n");
    const U1 = f.commit("upstream 1");
    f.git("checkout", "-q", "unit");
    f.git("merge", "-q", "--no-ff", "--no-commit", U1);
    f.write("evil.txt", "unreviewed\n");
    f.git("add", "-A");
    f.git("commit", "-q", "-m", "Merge origin/master into unit (evil M1)");
    f.git("checkout", "-q", "master");
    f.write("up2.txt", "up2\n");
    const U2 = f.commit("upstream 2");
    f.git("checkout", "-q", "unit");
    f.git("merge", "-q", "--no-ff", "--no-commit", U2);
    f.git("rm", "-q", "evil.txt");
    f.git("commit", "-q", "-m", "Merge origin/master into unit (clean C)");
    const C = f.git("rev-parse", "HEAD");
    // Precondition: final tree C matches a clean replay of B..R onto U2.
    const B = f.git("merge-base", R, U2);
    assert.equal(f.git("merge-tree", "--write-tree", "--no-messages", "--merge-base", B, U2, R), f.git("rev-parse", `${C}^{tree}`));
    const r = f.covers(R, C, U2);
    assert.equal(r.ok, false);
    assert.match(r.reason, /intermediate merge .* changed the unit diff|intermediate merge .* tree is not/);
  }
  // 2. Intermediate merge of a non-upstream merge commit (2-parent commit not on U), reverted by C.
  {
    const f = repo();
    const B = f.git("rev-parse", "HEAD");
    f.git("checkout", "-q", "-b", "unit");
    f.write("u.txt", "u\n");
    const R = f.commit("unit");
    f.git("checkout", "-q", "master");
    f.write("up1.txt", "up1\n");
    const U1 = f.commit("upstream 1");
    // Create a 2-parent merge commit S off B+U1 (not an ancestor of U1, not descending from R) with unreviewed content.
    f.git("checkout", "-q", "-b", "side", B);
    f.git("merge", "-q", "--no-ff", "--no-commit", U1);
    f.write("evil.txt", "from side merge\n");
    f.git("add", "-A");
    f.git("commit", "-q", "-m", "side merge");
    const S = f.git("rev-parse", "HEAD");
    // Merge S into unit and drop evil.txt so C's tree matches clean replay onto U1.
    f.git("checkout", "-q", "unit");
    f.git("merge", "-q", "--no-ff", "--no-commit", S);
    f.git("rm", "-f", "-q", "evil.txt");
    f.git("commit", "-q", "-m", "Merge side into unit");
    const C = f.git("rev-parse", "HEAD");
    assert.equal(f.git("merge-tree", "--write-tree", "--no-messages", "--merge-base", B, U1, R), f.git("rev-parse", `${C}^{tree}`));
    const r = f.covers(R, C, U1);
    assert.equal(r.ok, false);
    assert.match(r.reason, /not an upstream merge/);
  }
});

test("tree mismatch with no verified upstream is stale", () => {
  const f = repo();
  const R = f.commit("unit");
  f.write("x.txt", "x\n");
  const C = f.commit("more");
  const r = f.covers(R, C, "");
  assert.equal(r.ok, false);
  assert.match(r.reason, /no verified upstream/);
});

test("a non-ancestor (the same change cherry-picked onto another line) is stale", () => {
  const f = repo();
  f.git("checkout", "-q", "-b", "unit");
  f.write("u.txt", "u\n");
  const R = f.commit("unit");
  f.git("checkout", "-q", "master");
  f.write("up.txt", "up\n");
  const U = f.commit("upstream");
  f.git("checkout", "-q", "-b", "redo");
  f.git("cherry-pick", R);
  const C = f.git("rev-parse", "HEAD");
  const r = f.covers(R, C, U);
  assert.equal(r.ok, false);
  assert.match(r.reason, /not an ancestor/);
});

test("a changed unit diff still refuses: an extra unit commit, an evil merge, a mode flip, other binary bytes", () => {
  // An extra unit commit after the upstream merge.
  {
    const { covers, R, U, edit, commit } = grokRowShape();
    edit("s.txt", 3, "line 3 s unit CHANGED");
    const C = commit("sneaky follow-up");
    const r = covers(R, C, U);
    assert.equal(r.ok, false);
    assert.match(r.reason, /not an upstream merge/);
  }
  // An evil merge: the catch-up merge also edits the unit's hunk.
  {
    const { covers, R, U, git, edit } = grokRowShape();
    git("reset", "-q", "--hard", "HEAD~1");
    git("merge", "-q", "--no-ff", "--no-commit", U);
    edit("s.txt", 3, "line 3 s unit EVIL");
    git("add", "-A");
    git("commit", "-q", "-m", "Merge origin/master into unit");
    const r = covers(R, git("rev-parse", "HEAD"), U);
    assert.equal(r.ok, false);
    assert.match(r.reason, /unit diff changed/);
  }
  // An evil merge that rewrites an upstream file (the unit diff gains a path).
  {
    const { covers, R, U, git, write } = grokRowShape();
    git("reset", "-q", "--hard", "HEAD~1");
    git("merge", "-q", "--no-ff", "--no-commit", U);
    write("b8.txt", "not what upstream wrote\n");
    git("add", "-A");
    git("commit", "-q", "-m", "Merge origin/master into unit");
    assert.equal(covers(R, git("rev-parse", "HEAD"), U).ok, false);
  }
  // A mode flip in the merge.
  {
    const { covers, R, U, git, cwd } = grokRowShape();
    git("reset", "-q", "--hard", "HEAD~1");
    git("merge", "-q", "--no-ff", "--no-commit", U);
    chmodSync(path.join(cwd, "grok.txt"), 0o755);
    git("update-index", "--chmod=+x", "grok.txt");
    git("commit", "-q", "-m", "Merge origin/master into unit");
    const C = git("rev-parse", "HEAD");
    assert.match(git("ls-tree", C, "grok.txt"), /^100755/);
    assert.equal(covers(R, C, U).ok, false);
  }
  // Binary: a clean merge keeps the reviewed bytes; other bytes in the merge refuse.
  {
    const f = repo();
    f.git("checkout", "-q", "-b", "unit");
    f.write("img.bin", Buffer.from([0, 1, 2, 3, 255, 0, 7]));
    const R = f.commit("binary asset");
    f.git("checkout", "-q", "master");
    f.write("up.txt", "up\n");
    const U = f.commit("upstream");
    f.git("checkout", "-q", "unit");
    const C = f.mergeIn("master", "Merge origin/master into unit");
    assert.equal(f.covers(R, C, U).ok, true);
    f.git("reset", "-q", "--hard", R);
    f.git("merge", "-q", "--no-ff", "--no-commit", U);
    f.write("img.bin", Buffer.from([0, 1, 2, 3, 255, 0, 8]));
    f.git("add", "-A");
    f.git("commit", "-q", "-m", "Merge origin/master into unit");
    assert.equal(f.covers(R, f.git("rev-parse", "HEAD"), U).ok, false);
  }
});

test("a rename is compared as its exact delete + add; a clean merge keeps it, an edited copy refuses", () => {
  const f = repo();
  f.git("checkout", "-q", "-b", "unit");
  f.git("mv", "s.txt", "s2.txt");
  const R = f.commit("rename");
  f.git("checkout", "-q", "master");
  f.write("up.txt", "up\n");
  const U = f.commit("upstream");
  f.git("checkout", "-q", "unit");
  const C = f.mergeIn("master", "Merge origin/master into unit");
  assert.equal(f.covers(R, C, U).ok, true);
  f.git("reset", "-q", "--hard", R);
  f.git("merge", "-q", "--no-ff", "--no-commit", U);
  f.write("s2.txt", lines(5, " s").concat("added in merge"));
  f.git("add", "-A");
  f.git("commit", "-q", "-m", "Merge origin/master into unit");
  assert.equal(f.covers(R, f.git("rev-parse", "HEAD"), U).ok, false);
});

test("doubt is stale: upstream inside the hunk context, a non-upstream merge, a narrow range, an older upstream", () => {
  // Upstream edits two lines above the unit's hunk: git merges cleanly, but the hunk's context changed.
  {
    const f = repo();
    f.git("checkout", "-q", "-b", "unit");
    f.edit("a.txt", 30, "line 30 unit");
    const R = f.commit("unit");
    f.git("checkout", "-q", "master");
    f.edit("a.txt", 28, "line 28 up");
    const U = f.commit("upstream near the hunk");
    f.git("checkout", "-q", "unit");
    const C = f.mergeIn("master", "Merge origin/master into unit");
    const r = f.covers(R, C, U);
    assert.equal(r.ok, false);
    assert.match(r.reason, /unit diff changed/);
  }
  // A merge of an unreviewed side branch (not upstream) after the review.
  {
    const { covers, R, U, git, write, commit, mergeIn } = grokRowShape();
    git("checkout", "-q", "-b", "side", U);
    write("side.txt", "unreviewed\n");
    commit("side work");
    git("checkout", "-q", "unit");
    const C = mergeIn("side", "Merge side into unit");
    const r = covers(R, C, U);
    assert.equal(r.ok, false);
    assert.match(r.reason, /not an upstream merge/);
  }
  // A range review of only the last unit commit does not cover the unit's earlier commit.
  {
    const f = repo();
    f.git("checkout", "-q", "-b", "unit");
    f.write("u1.txt", "1\n");
    const first = f.commit("unit 1");
    f.write("u2.txt", "2\n");
    const R = f.commit("unit 2");
    f.git("checkout", "-q", "master");
    f.write("up.txt", "up\n");
    const U = f.commit("upstream");
    f.git("checkout", "-q", "unit");
    const C = f.mergeIn("master", "Merge origin/master into unit");
    assert.equal(f.covers(R, C, U).ok, true);
    const r = f.covers(R, C, U, first.slice(0, 10));
    assert.equal(r.ok, false);
    assert.match(r.reason, /range does not cover/);
  }
  // The upstream handed in must contain what was merged; an older upstream leaves the merged side unexplained.
  {
    const { covers, R, C, git } = grokRowShape();
    const older = git("rev-parse", "master~1");
    assert.equal(covers(R, C, older).ok, false);
    assert.equal(covers(R, C, C).ok, false, "a candidate already upstream is not a merge onto it");
  }
  // Garbage in: short or unknown shas.
  {
    const { covers, R, C, U } = grokRowShape();
    assert.equal(covers(R.slice(0, 8), C, U).ok, false);
    assert.equal(covers(R, "f".repeat(40), U).ok, false);
  }
});

test("canonicalUnitDiff drops only hunk positions and text blob ids", () => {
  const patch = [
    "diff --git a/x.txt b/x.txt", "index 1111111..2222222 100644", "--- a/x.txt", "+++ b/x.txt",
    "@@ -12,3 +12,4 @@ function f() {", " a", "+b", " c", " d",
    "diff --git a/y.bin b/y.bin", "index 3333333..4444444 100644", "GIT binary patch", "literal 3", "Hcmd;J0000",
  ].join("\n");
  const out = canonicalUnitDiff(patch);
  assert.match(out, /^index 100644$/m);
  assert.match(out, /^@@ -,3 \+,4 @@$/m);
  assert.match(out, /^index 3333333\.\.4444444 100644$/m, "binary keeps its blob ids");
  assert.equal(canonicalUnitDiff(patch.replace("-12,3 +12,4", "-40,3 +41,4")), out);
  assert.notEqual(canonicalUnitDiff(patch.replace("+b", "+B")), out);
});

// idea-2946 (gate audit 12-19 row 11): below Tier A, a reviewed change cherry-picked or rebased onto a newer upstream (a new,
// non-descendant SHA) keeps its review when the change is patch-equivalent and the new base contains the reviewed base.
function cherryShape() {
  const f = repo();
  f.git("checkout", "-q", "-b", "unit");
  f.edit("a.txt", 30, "line 30 unit");
  f.commit("unit 1");
  f.write("u.txt", "u\n");
  const R = f.commit("unit 2");
  f.git("checkout", "-q", "master");
  f.edit("a.txt", 2, "line 2 up");
  const U = f.commit("upstream");
  const eq = (reviewed, candidate, upstream = U, base = "") => reviewPatchEquivalent({ reviewed, candidate, upstream, base, cwd: f.cwd });
  return { ...f, R, U, eq };
}

test("idea-2946: a commit-for-commit cherry-pick and a squashed rebase onto newer upstream are patch-equivalent", () => {
  const f = cherryShape();
  f.git("checkout", "-q", "-b", "redo", f.U);
  f.git("cherry-pick", `${f.R}~2..${f.R}`);
  const C = f.git("rev-parse", "HEAD");
  assert.equal(f.covers(f.R, C, f.U).ok, false, "reviewCoversTip itself stays ancestor-bound");
  assert.deepEqual(f.eq(f.R, C), { ok: true, path: "patch-equivalent", reason: "" });
  assert.equal(f.eq(f.R, C, f.U, f.git("rev-parse", `${f.R}~2`)).ok, true, "a range verdict naming the unit's base");
  f.git("checkout", "-q", "-b", "squash", f.U);
  f.git("merge", "-q", "--squash", f.R);
  const S = f.commit("squashed");
  assert.equal(f.eq(f.R, S).ok, true);
  // Same base, new commit metadata only (an amended message): N == B.
  f.git("checkout", "-q", "-b", "amend", `${f.R}~2`);
  f.git("cherry-pick", `${f.R}~2..${f.R}`);
  f.git("commit", "-q", "--amend", "-m", "unit 2 reworded");
  assert.equal(f.eq(f.R, f.git("rev-parse", "HEAD")).ok, true);
});

test("idea-2946: a changed change, an older base, a narrow range or no upstream is not patch-equivalent", () => {
  const f = cherryShape();
  f.git("checkout", "-q", "-b", "redo", f.U);
  f.git("cherry-pick", `${f.R}~2..${f.R}`);
  f.write("extra.txt", "extra\n");
  const extra = f.commit("extra unit commit");
  assert.match(f.eq(f.R, extra).reason, /not patch-equivalent/);
  f.git("checkout", "-q", "-b", "ws", f.U);
  f.git("cherry-pick", `${f.R}~2..${f.R}`);
  f.write("u.txt", "u \n"); // whitespace drift patch-id would ignore
  f.git("add", "-A");
  f.git("commit", "-q", "--amend", "--no-edit");
  const ws = f.git("rev-parse", "HEAD");
  assert.equal(f.eq(f.R, ws).ok, false);
  // The candidate sits on an older base than the review (rebased backwards).
  f.git("checkout", "-q", "-b", "newer", f.U);
  f.write("up2.txt", "up2\n");
  const U2 = f.commit("upstream 2");
  f.git("checkout", "-q", "-b", "reviewed2", U2);
  f.git("cherry-pick", `${f.R}~2..${f.R}`);
  const R2 = f.git("rev-parse", "HEAD");
  f.git("checkout", "-q", "-b", "older", f.U);
  f.git("cherry-pick", `${f.R}~2..${f.R}`);
  const older = f.git("rev-parse", "HEAD");
  assert.match(f.eq(R2, older, U2).reason, /does not contain the reviewed base|already upstream|no unique/);
  const ok = f.git("rev-parse", "redo~1");
  assert.match(f.eq(f.R, ok, f.U, f.git("rev-parse", `${f.R}~1`)).reason, /does not cover the whole unit/);
  assert.match(f.eq(f.R, ok, "").reason, /no verified upstream/);
  assert.match(f.eq(f.R, f.R).reason, /same commit|already upstream/);
});

test("idea-2946: upstream whitespace in the hunk context: patch-id path accepts; a real context edit refuses", () => {
  const f = cherryShape();
  for (const [text, ok] of [["line 28 ", true], ["line 28 changed", false]]) {
    f.git("checkout", "-q", "-B", "up", f.U);
    f.edit("a.txt", 28, text);
    const U2 = f.commit(`upstream ctx ${ok}`);
    f.git("checkout", "-q", "-B", "redo", U2);
    f.git("cherry-pick", `${f.R}~2..${f.R}`);
    const C = f.git("rev-parse", "HEAD");
    const r = f.eq(f.R, C, U2);
    assert.equal(r.ok, ok, `${text}: ${r.reason}`);
  }
});

// M2 (rn-3fa14ffe113a): the final-tree checks alone let history-only content ride along. Fail closed: a net-empty reviewed
// change, a merge among the candidate's commits, or an extra commit (an add + its revert) never carries the PASS.
test("idea-2946 M2: empty net diff, a merge in the candidate, an extra add+revert pair are not patch-equivalent", () => {
  const f = cherryShape();
  // A reviewed series that cancels itself (add then remove), replayed onto upstream commit for commit.
  f.git("checkout", "-q", "-b", "cancel", `${f.R}~2`);
  f.write("evil.txt", "evil\n");
  f.commit("add");
  f.git("rm", "-q", "evil.txt");
  const R0 = f.commit("remove");
  f.git("checkout", "-q", "-b", "cancel-redo", f.U);
  f.git("cherry-pick", `${R0}~2..${R0}`);
  assert.match(f.eq(R0, f.git("rev-parse", "HEAD")).reason, /empty net diff/);
  // The reviewed commits replayed, plus a merged side branch that adds and removes a file (same net diff and tree).
  f.git("checkout", "-q", "-b", "merged", f.U);
  f.git("cherry-pick", `${f.R}~2..${f.R}`);
  f.git("checkout", "-q", "-b", "side");
  f.write("evil.txt", "evil\n");
  f.commit("side add");
  f.git("rm", "-q", "evil.txt");
  f.commit("side remove");
  f.git("checkout", "-q", "merged");
  const M = f.mergeIn("side", "merge side");
  assert.match(f.eq(f.R, M).reason, /include a merge/);
  // The reviewed commits replayed, plus an extra commit and its revert on the same line.
  f.git("checkout", "-q", "-b", "reverted", f.U);
  f.git("cherry-pick", `${f.R}~2..${f.R}`);
  f.write("evil.txt", "evil\n");
  const X = f.commit("extra");
  f.git("revert", "--no-edit", X);
  assert.match(f.eq(f.R, f.git("rev-parse", "HEAD")).reason, /not patch-equivalent/);
});

// Round 3 M1 (rn-1d1c1e0171f7): patch-id ignores whitespace and hunk positions and only the final tree was replayed, so an
// unreviewed intermediate tree could inherit the PASS. Each candidate commit's tree must be the reviewed prefix on its base.
test("idea-2946 r3 M1: an intermediate tree that differs by whitespace or hunk position is not patch-equivalent", () => {
  const f = cherryShape();
  const block = ["p", "q", "r", "s", "t", "u", "v"];
  const plain = [...block, ...block, ...block];
  const withX = (at, x = "X") => [...plain.slice(0, at), x, ...plain.slice(at)];
  // Reviewed series: add r.txt, insert X in block 1, drop it again, add w.txt (non-empty net diff, same final tree).
  const series = (insert) => {
    f.write("r.txt", plain);
    f.commit("add r");
    f.write("r.txt", insert);
    f.commit("insert X");
    f.write("r.txt", plain);
    f.commit("drop X");
    f.write("w.txt", "w\n");
    return f.commit("add w");
  };
  f.git("checkout", "-q", "-b", "rev3", f.R);
  const R = series(withX(4));
  for (const [label, insert] of [["hunk position (block 2)", withX(11)], ["whitespace", withX(4, "X ")]]) {
    f.git("checkout", "-q", "-B", "cand3", f.U);
    f.git("cherry-pick", `${f.R}~2..${f.R}`);
    const C = series(insert);
    assert.equal(f.git("diff", "--name-only", `${C}~4`, C), "r.txt\nw.txt", `${label}: same final change`);
    const r = f.eq(R, C);
    assert.equal(r.ok, false, `${label} must refuse`);
    assert.match(r.reason, /is not reviewed commit .* on the candidate's base/, label);
  }
  // Same series replayed faithfully (cherry-pick) still carries.
  f.git("checkout", "-q", "-B", "cand3", f.U);
  f.git("cherry-pick", `${f.R}~2..${R}`);
  assert.deepEqual(f.eq(R, f.git("rev-parse", "HEAD")), { ok: true, path: "patch-equivalent", reason: "" });
});

test("idea-2946 r3 M1: a clean multi-commit rebase onto upstream that edits the same file still carries", () => {
  const f = cherryShape();
  f.git("checkout", "-q", "-b", "rev3", f.R);
  f.edit("a.txt", 15, "line 15 unit");
  f.commit("unit 3");
  f.edit("a.txt", 30, "line 30 unit again");
  const R = f.commit("unit 4");
  f.git("checkout", "-q", "-b", "up3", f.U);
  f.edit("a.txt", 5, "line 5 up");
  const U2 = f.commit("upstream 2");
  f.git("checkout", "-q", "-b", "rebased", R);
  f.git("rebase", "-q", U2);
  const C = f.git("rev-parse", "HEAD");
  assert.notEqual(C, R);
  assert.deepEqual(f.eq(R, C, U2), { ok: true, path: "patch-equivalent", reason: "" });
});
