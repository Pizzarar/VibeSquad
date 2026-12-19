// idea-2854 syntax gate: server/syntax-guard.mjs, run by .githooks/pre-push (push-guard checkPush) and .githooks/pre-merge-commit.
// A changed .mjs/.js/.cjs that fails `node --check` can't be pushed to, or merged into, master/main.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";

import { checkFastForwardSyntax, checkMergeSyntax, checkPush } from "../server/push-guard.mjs";
import { checkEntries, checkPushedSyntax, checkStagedSyntax, failClosed, formatSyntaxRefusal, nodeCheck, parseCheckError, parseEntries, pushedJsPaths } from "../server/syntax-guard.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const HOOKS = join(ROOT, ".githooks").replace(/\\/g, "/");
// The TS2 63a39fff shape: literal backticks inside a template literal.
const BROKEN = "export const help = `usage: vs x\n  run `vs y` first`;\n";
const GOOD = "export const help = `usage: vs x\\n  run \\`vs y\\` first`;\n";

const tmp = mkdtempSync(join(tmpdir(), "vs-syntax-guard-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const SEED = join(tmp, "seed");

function env(extra = {}) {
  const e = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(VS_|GIT_|PASEO_)/.test(k)) e[k] = v;
  return {
    ...e,
    VIBESQUAD_HOME: join(tmp, "home"),
    VIBESQUAD_TEAMS_FILE: join(tmp, "teams.json"),
    VS_LANE: "lane-alpha",
    GIT_AUTHOR_NAME: "Test Agent",
    GIT_AUTHOR_EMAIL: "agent@example.invalid",
    GIT_COMMITTER_NAME: "Test Agent",
    GIT_COMMITTER_EMAIL: "agent@example.invalid",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "commit.gpgsign",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "core.autocrlf",
    GIT_CONFIG_VALUE_1: "false",
    ...extra,
  };
}
function run(cwd, args, extra = {}) {
  const r = spawnSync("git", args, { cwd, env: env(extra), encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function ok(cwd, args) {
  const r = run(cwd, args);
  assert.equal(r.code, 0, `git ${args.join(" ")}\n${r.err}`);
  return r.out.trim();
}
function write(work, rel, text) {
  mkdirSync(dirname(join(work, rel)), { recursive: true });
  writeFileSync(join(work, rel), text);
}
// noVerify: a broken commit that reached master past pre-commit (review2 L gates master commits), for the pre-push gate to catch.
function commitAll(work, msg, { noVerify = false } = {}) {
  ok(work, ["add", "-A"]);
  ok(work, ["commit", "-q", ...(noVerify ? ["--no-verify"] : []), "-m", msg]);
  return ok(work, ["rev-parse", "HEAD"]);
}

before(() => {
  writeFileSync(join(tmp, "teams.json"), JSON.stringify({ teams: [{ id: "squad-a", name: "Squad A", paths: ["work"], lanes: [{ id: "lane-alpha", name: "Alpha", code: "Alp" }] }] }));
  ok(tmp, ["init", "-q", "--template=", "-b", "master", SEED]);
  write(SEED, "package.json", JSON.stringify({ type: "module" }));
  write(SEED, "cli/vs.mjs", "export const ok = 1;\n");
  write(SEED, "old.mjs", "export const old = 1;\n");
  write(SEED, "legacy/package.json", JSON.stringify({ type: "commonjs" }));
  write(SEED, "legacy/a.js", "module.exports = 1;\n");
  commitAll(SEED, "base");
});

let n = 0;
function freshRepo({ hooks = true } = {}) {
  const dir = join(tmp, `r${++n}`);
  mkdirSync(dir, { recursive: true });
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  ok(dir, ["clone", "-q", "--bare", "--template=", SEED, origin]);
  ok(dir, ["clone", "-q", "--template=", origin, work]);
  if (hooks) ok(work, ["config", "core.hooksPath", HOOKS]);
  return { work, origin };
}
const tipOf = (origin) => ok(origin, ["rev-parse", "master"]);

describe("syntax-guard: pure helpers", () => {
  test("parseCheckError reads the [stdin] line and the SyntaxError message", () => {
    const text = "[stdin]:2\n  run `vs y` first`;\n       ^^\n\nSyntaxError: Unexpected identifier 'vs'\n    at checkSyntax (node:internal)\n";
    assert.deepEqual(parseCheckError(text), { line: 2, message: "SyntaxError: Unexpected identifier 'vs'" });
    assert.deepEqual(parseCheckError(""), { line: null, message: "parse failed" });
  });

  test("parseEntries keeps every mode (symlinks/submodules are resolved or refused later), stage 0 for the index", () => {
    const tree = ["100644 blob aaa\ta b.mjs", "120000 blob bbb\tlink.mjs", "160000 commit ccc\tsub", "100755 blob ddd\tbin/x.js"].join("\0");
    assert.deepEqual([...parseEntries(tree).keys()], ["a b.mjs", "link.mjs", "sub", "bin/x.js"]);
    assert.equal(parseEntries(tree).get("link.mjs").mode, "120000");
    const idx = ["100644 aaa 0\tok.mjs", "100644 bbb 2\tconflict.mjs"].join("\0");
    assert.deepEqual([...parseEntries(idx, { staged: true }).keys()], ["ok.mjs"]);
  });

  test("formatSyntaxRefusal names file:line; a git error (no failures) says it could not check; ok -> empty", () => {
    const msg = formatSyntaxRefusal({ ok: false, failures: [{ path: "cli/vs.mjs", line: 12, message: "SyntaxError: x" }] }, { ref: "refs/heads/master" });
    assert.match(msg, /refusing to push refs\/heads\/master: 1 JS file\(s\) fail `node --check`/);
    assert.match(msg, /cli\/vs\.mjs:12 {2}SyntaxError: x/);
    assert.match(formatSyntaxRefusal({ ok: false, failures: [], error: "syntax gate: boom (fail closed)" }), /could not check[\s\S]*boom \(fail closed\)/);
    assert.equal(formatSyntaxRefusal({ ok: true, failures: [] }), "");
  });

  test("nodeCheck: module vs commonjs input types; a hashbang parses", async () => {
    assert.equal((await nodeCheck(Buffer.from(GOOD), "module")).ok, true);
    assert.equal((await nodeCheck(Buffer.from(BROKEN), "module")).ok, false);
    assert.equal((await nodeCheck(Buffer.from("#!/usr/bin/env node\nexport const x = 1;\n"), "module")).ok, true);
    assert.equal((await nodeCheck(Buffer.from("export const x = 1;\n"), "commonjs")).ok, false);
  });
});

describe("syntax-guard: checkPushedSyntax on a real repo", () => {
  test("a broken changed file is refused with file:line; good, deleted, renamed-good and non-JS files pass", async () => {
    const { work } = freshRepo({ hooks: false });
    const base = ok(work, ["rev-parse", "HEAD"]);
    write(work, "dir with space/good file.mjs", GOOD);
    write(work, "notes.txt", BROKEN); // non-JS: never parsed
    write(work, "types.ts", BROKEN); // .ts is not in scope
    ok(work, ["rm", "-q", "old.mjs"]); // deleted: skipped
    commitAll(work, "good stuff");
    const good = ok(work, ["rev-parse", "HEAD"]);
    const r1 = await checkPushedSyntax({ localSha: good, exclude: [base], cwd: work });
    assert.deepEqual(r1, { ok: true, checked: 1, failures: [] });

    write(work, "cli/vs.mjs", `// header\n${BROKEN}`);
    ok(work, ["mv", "legacy/a.js", "legacy/b.js"]); // rename: checked under the new name (commonjs via legacy/package.json)
    commitAll(work, "break vs.mjs");
    const bad = ok(work, ["rev-parse", "HEAD"]);
    assert.deepEqual(pushedJsPaths({ localSha: bad, exclude: [base], cwd: work }).sort(), ["cli/vs.mjs", "dir with space/good file.mjs", "legacy/b.js"]);
    const r2 = await checkPushedSyntax({ localSha: bad, exclude: [base], cwd: work });
    assert.equal(r2.ok, false);
    assert.equal(r2.checked, 3);
    assert.deepEqual(r2.failures.map((f) => [f.path, f.line]), [["cli/vs.mjs", 3]]);
    assert.match(r2.failures[0].message, /SyntaxError/);
  });

  test("reads the pushed commit, not the working tree; a later fix commit in the same range passes", async () => {
    const { work } = freshRepo({ hooks: false });
    const base = ok(work, ["rev-parse", "HEAD"]);
    write(work, "cli/vs.mjs", BROKEN);
    const bad = commitAll(work, "broken");
    write(work, "cli/vs.mjs", GOOD); // fixed on disk, not committed
    assert.equal((await checkPushedSyntax({ localSha: bad, exclude: [base], cwd: work })).ok, false);
    const fixed = commitAll(work, "fix");
    assert.equal((await checkPushedSyntax({ localSha: fixed, exclude: [base], cwd: work })).ok, true, "net diff: the tip parses");
  });

  test(".js follows the nearest package.json type; a commonjs file with ESM syntax fails", async () => {
    const { work } = freshRepo({ hooks: false });
    const base = ok(work, ["rev-parse", "HEAD"]);
    write(work, "legacy/a.js", "export const x = 1;\n");
    write(work, "top.js", "export const y = 1;\n"); // root package.json: module
    write(work, "x.cjs", "module.exports = 2;\n");
    const tip = commitAll(work, "js types");
    const r = await checkPushedSyntax({ localSha: tip, exclude: [base], cwd: work });
    assert.deepEqual(r.failures.map((f) => f.path), ["legacy/a.js"]);
    assert.equal(r.checked, 3);
  });

  test("new-branch range (--remotes=origin) uses the commit walk", async () => {
    const { work } = freshRepo({ hooks: false });
    write(work, "cli/vs.mjs", BROKEN);
    const tip = commitAll(work, "broken");
    const r = await checkPushedSyntax({ localSha: tip, exclude: ["--remotes=origin"], cwd: work });
    assert.deepEqual(r.failures.map((f) => f.path), ["cli/vs.mjs"]);
  });
});

describe("syntax-guard: the hooks", () => {
  test("pre-push refuses a broken .mjs on master (origin unchanged), then passes once fixed", () => {
    const { work, origin } = freshRepo();
    const before = tipOf(origin);
    write(work, "cli/vs.mjs", BROKEN);
    commitAll(work, "broken help line", { noVerify: true });
    const t0 = Date.now();
    const r = run(work, ["push", "origin", "master"]);
    const ms = Date.now() - t0;
    assert.notEqual(r.code, 0, r.err);
    assert.match(r.err, /vs syntax gate \(idea-2854\): refusing to push refs\/heads\/master/);
    assert.match(r.err, /cli\/vs\.mjs:2 {2}SyntaxError/);
    assert.equal(tipOf(origin), before);
    write(work, "cli/vs.mjs", GOOD);
    const fixed = commitAll(work, "fix help line");
    const r2 = run(work, ["push", "origin", "master"]);
    assert.equal(r2.code, 0, r2.err);
    assert.equal(tipOf(origin), fixed);
    process.stderr.write(`# pre-push hook (refusal path) took ${ms} ms\n`);
  });

  test("pre-push: unit branches are not gated (WIP pushes stay possible); deleting a JS file passes", () => {
    const { work, origin } = freshRepo();
    ok(work, ["checkout", "-q", "-b", "unit-wip"]);
    write(work, "wip.mjs", BROKEN);
    commitAll(work, "wip");
    assert.equal(run(work, ["push", "-q", "origin", "unit-wip"]).code, 0);
    ok(work, ["checkout", "-q", "master"]);
    ok(work, ["rm", "-q", "old.mjs"]);
    const del = commitAll(work, "delete old.mjs");
    const r = run(work, ["push", "origin", "master"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(tipOf(origin), del);
  });

  test("pre-merge-commit refuses merging a branch with a broken file into master; a good branch merges", () => {
    const { work } = freshRepo();
    ok(work, ["checkout", "-q", "-b", "feat-bad"]);
    write(work, "server/x.mjs", BROKEN);
    commitAll(work, "bad");
    ok(work, ["checkout", "-q", "-b", "feat-good", "master"]);
    write(work, "server/y.mjs", GOOD);
    commitAll(work, "good");
    ok(work, ["checkout", "-q", "master"]);
    const head = ok(work, ["rev-parse", "HEAD"]);
    const r = run(work, ["merge", "--no-ff", "-m", "Merge feat-bad (@alp x)", "feat-bad"]);
    assert.notEqual(r.code, 0);
    assert.match(r.err, /vs syntax gate \(idea-2854\): refusing to merge into refs\/heads\/master/);
    assert.match(r.err, /server\/x\.mjs:2/);
    assert.equal(ok(work, ["rev-parse", "HEAD"]), head);
    ok(work, ["merge", "--abort"]);
    const g = run(work, ["merge", "--no-ff", "-m", "Merge feat-good (@alp y)", "feat-good"]);
    assert.equal(g.code, 0, g.err);
  });

  test("checkStagedSyntax skips a blob origin/master already has (pulling a broken origin is not blocked twice)", async () => {
    const { work } = freshRepo({ hooks: false });
    write(work, "cli/vs.mjs", BROKEN);
    commitAll(work, "broken on origin");
    ok(work, ["push", "-q", "--no-verify", "origin", "master"]);
    ok(work, ["fetch", "-q", "origin"]);
    ok(work, ["reset", "-q", "--hard", "HEAD~1"]);
    ok(work, ["merge", "--no-ff", "--no-commit", "origin/master"]);
    assert.deepEqual(await checkStagedSyntax({ cwd: work }), { ok: true, checked: 0, failures: [] });
    ok(work, ["merge", "--abort"]);
  });
});

// ---- idea-2854 review rn-19fd6412d9b2 (grok FAIL 0/1/2/2) regressions ----

describe("syntax-guard review fixes", () => {
  test("H1: a >1 MiB whole-tree listing (push-guard's injected git) still checks instead of failing closed on maxBuffer", async () => {
    const { work, origin } = freshRepo();
    // ~5000 index entries with ~200-char paths, all one blob: `ls-tree -r -z` is ~1.3 MiB, past Node's 1 MiB default.
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: work, input: "x\n", encoding: "utf8" }).trim();
    const pad = "p".repeat(180);
    const lines = Array.from({ length: 5200 }, (_, i) => `100644 ${blob}\tbulk/${pad}/${String(i).padStart(5, "0")}.png\n`).join("");
    execFileSync("git", ["update-index", "--index-info"], { cwd: work, input: lines, env: env() });
    ok(work, ["commit", "-q", "-m", "bulk assets"]);
    const listing = execFileSync("git", ["ls-tree", "-r", "-z", "HEAD"], { cwd: work, maxBuffer: 64 * 1024 * 1024 });
    assert.ok(listing.length > 1024 * 1024, `fixture listing must pass 1 MiB (got ${listing.length})`);
    // The bulk entries exist only in the index, so stage just the one file (`add -A` would delete them).
    const commitOne = (rel, text, msg) => {
      write(work, rel, text);
      ok(work, ["add", "--", rel]);
      ok(work, ["commit", "-q", "--no-verify", "-m", msg]);
      assert.ok(execFileSync("git", ["ls-tree", "-r", "-z", "HEAD"], { cwd: work, maxBuffer: 64 * 1024 * 1024 }).length > 1024 * 1024, "tip tree stays > 1 MiB");
      return ok(work, ["rev-parse", "HEAD"]);
    };
    const good = commitOne("cli/vs.mjs", GOOD, "good change");
    const r = run(work, ["push", "origin", "master"]);
    assert.equal(r.code, 0, r.err);
    assert.doesNotMatch(r.err, /ENOBUFS|maxBuffer|fail closed/);
    assert.equal(tipOf(origin), good);
    commitOne("cli/vs.mjs", BROKEN, "broken change");
    const r2 = run(work, ["push", "origin", "master"]);
    assert.notEqual(r2.code, 0);
    assert.match(r2.err, /cli\/vs\.mjs:2 {2}SyntaxError/);
    // the staged (merge) listing too: ls-files -s of the same tree
    ok(work, ["reset", "-q", "--soft", "HEAD~1"]);
    ok(work, ["reset", "-q", "HEAD", "--", "cli/vs.mjs"]);
    ok(work, ["checkout", "-q", "-b", "feat-big"]);
    commitOne("server/z.mjs", BROKEN, "bad");
    ok(work, ["checkout", "-q", "master"]);
    ok(work, ["merge", "--no-ff", "--no-commit", "--no-verify", "feat-big"]);
    const m = await checkMergeSyntax({ cwd: work });
    assert.equal(m.ok, false);
    assert.deepEqual(m.syntax.failures.map((f) => f.path), ["server/z.mjs"]);
    ok(work, ["merge", "--abort"]);
  });

  test("M1: a fast-forward of master onto a broken .mjs is refused and undone by post-merge; good ff, pull of origin, and a hooks-off merge commit stay", () => {
    const { work, origin } = freshRepo();
    const head = ok(work, ["rev-parse", "HEAD"]);
    ok(work, ["checkout", "-q", "-b", "feat-ff-bad"]);
    write(work, "server/x.mjs", BROKEN);
    commitAll(work, "bad");
    ok(work, ["checkout", "-q", "master"]);
    const r = run(work, ["merge", "--ff-only", "feat-ff-bad"]);
    assert.match(r.err, /vs syntax gate \(idea-2854\): refusing to fast-forward refs\/heads\/master/);
    assert.match(r.err, /server\/x\.mjs:2 {2}SyntaxError/);
    assert.match(r.err, /fast-forward undone/);
    assert.equal(ok(work, ["rev-parse", "HEAD"]), head, "master is back at its pre-merge tip");
    assert.equal(ok(work, ["status", "--porcelain"]), "", "worktree and index match the old tip");

    ok(work, ["checkout", "-q", "-b", "feat-ff-good", head]);
    write(work, "server/y.mjs", GOOD);
    const good = commitAll(work, "good");
    ok(work, ["checkout", "-q", "master"]);
    const g = run(work, ["merge", "--ff-only", "feat-ff-good"]);
    assert.equal(g.code, 0, g.err);
    assert.equal(ok(work, ["rev-parse", "HEAD"]), good);

    // review3: --no-verify skips pre-merge-commit only; post-merge still checks the merge commit and undoes it.
    const mc = run(work, ["merge", "--no-ff", "--no-verify", "-m", "Merge feat-ff-bad (@alp x)", "feat-ff-bad"]);
    assert.match(mc.err, /server\/x\.mjs:2 {2}SyntaxError/);
    assert.match(mc.err, /undone/);
    assert.equal(ok(work, ["rev-parse", "HEAD"]), good, "the --no-verify merge commit is undone");
    assert.doesNotMatch(mc.err, /could NOT undo/, "reset works while MERGE_HEAD exists (--merge, not --keep)");
    assert.equal(run(work, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).code, 1, "no merge left in progress");
    assert.equal(ok(work, ["status", "--porcelain"]), "", "worktree and index match the old tip");
    // The one bypass: hooks off for the command.
    const by = run(work, ["-c", "core.hooksPath=/dev/null", "merge", "--no-ff", "-m", "Merge feat-ff-bad (@alp x)", "feat-ff-bad"]);
    assert.equal(by.code, 0, by.err);
    assert.equal(ok(work, ["rev-parse", "HEAD^1"]), good);

    // A broken blob already on origin/master is not this pull's to fix: the ff of `git pull` is kept.
    const other = join(dirname(work), "other");
    ok(dirname(work), ["clone", "-q", "--template=", origin, other]);
    write(other, "legacy/bad.mjs", BROKEN);
    commitAll(other, "broken on origin");
    ok(other, ["push", "-q", "--no-verify", "origin", "master"]);
    ok(work, ["reset", "-q", "--hard", good]);
    ok(work, ["push", "-q", "--no-verify", "--force", "origin", "master"]); // origin = good (+ other's commit dropped)
    ok(other, ["fetch", "-q", "origin"]);
    ok(other, ["reset", "-q", "--hard", "origin/master"]);
    write(other, "legacy/bad.mjs", BROKEN);
    const brokenTip = commitAll(other, "broken on origin again");
    ok(other, ["push", "-q", "--no-verify", "origin", "master"]);
    const p = run(work, ["pull", "-q", "--ff-only", "origin", "master"]);
    assert.equal(p.code, 0, p.err);
    assert.doesNotMatch(p.err, /fast-forward undone/);
    assert.equal(ok(work, ["rev-parse", "HEAD"]), brokenTip);
  });

  test("M1: post-merge ignores --squash, unit branches and a git error fails closed (refuses, names the error)", async () => {
    const { work } = freshRepo({ hooks: false });
    assert.deepEqual(await checkFastForwardSyntax({ squash: "1", cwd: work }), { ok: true, message: "" });
    ok(work, ["checkout", "-q", "-b", "unit-x"]);
    assert.equal((await checkFastForwardSyntax({ cwd: work })).ok, true);
    ok(work, ["checkout", "-q", "master"]);
    const git = (args, cwd) => {
      if (args[0] === "symbolic-ref") return "refs/heads/master\n";
      throw new Error("fatal: boom");
    };
    const r = await checkFastForwardSyntax({ cwd: work, git });
    assert.equal(r.ok, false);
    assert.match(r.message, /could not check[\s\S]*boom \(fail closed\)/);
    assert.match(r.message, /ORIG_HEAD unreadable, could NOT undo/);
  });

  // ---- review2 rn-44ec1d12a74b ----
  test("review2 M: a fast-forward of master onto an existing merge commit is still checked and undone", () => {
    const { work } = freshRepo();
    const head = ok(work, ["rev-parse", "HEAD"]);
    ok(work, ["checkout", "-q", "-b", "other-bad"]);
    write(work, "server/x.mjs", BROKEN);
    commitAll(work, "bad");
    ok(work, ["checkout", "-q", "-b", "feat-merged", head]);
    // The unit's first move is a --no-ff merge (not on master: no gate), so its tip M has parents (head, other-bad).
    ok(work, ["merge", "-q", "--no-ff", "-m", "Merge other-bad", "other-bad"]);
    const m = ok(work, ["rev-parse", "HEAD"]);
    assert.equal(ok(work, ["rev-parse", "HEAD^1"]), head);
    ok(work, ["checkout", "-q", "master"]);
    const r = run(work, ["merge", "--ff-only", "feat-merged"]);
    assert.match(r.err, /refusing to fast-forward refs\/heads\/master/);
    assert.match(r.err, /server\/x\.mjs:2 {2}SyntaxError/);
    assert.match(r.err, /fast-forward undone/);
    assert.equal(ok(work, ["rev-parse", "HEAD"]), head, `master must not stay on ${m}`);
  });

  // ---- review3 rn-d6311da8f0c8 ----
  test("review3: a spoofed GIT_REFLOG_ACTION 'Merge made by' on a --ff-only onto a merge commit is still refused and undone", () => {
    const { work } = freshRepo();
    const head = ok(work, ["rev-parse", "HEAD"]);
    ok(work, ["checkout", "-q", "-b", "other-bad3"]);
    write(work, "server/x.mjs", BROKEN);
    commitAll(work, "bad");
    ok(work, ["checkout", "-q", "-b", "feat-merged3", head]);
    ok(work, ["merge", "-q", "--no-ff", "-m", "Merge other-bad3", "other-bad3"]);
    const m = ok(work, ["rev-parse", "HEAD"]);
    ok(work, ["checkout", "-q", "master"]);
    const r = run(work, ["merge", "--ff-only", "feat-merged3"], { GIT_REFLOG_ACTION: "merge x: Merge made by the 'ort' strategy" });
    assert.match(ok(work, ["log", "-g", "-2", "--format=%gs", "refs/heads/master", "--"]), /: Merge made by /, "the reflog subject is spoofed (review2's skip regex matched it)");
    assert.match(r.err, /refusing to fast-forward refs\/heads\/master/);
    assert.match(r.err, /server\/x\.mjs:2 {2}SyntaxError/);
    assert.match(r.err, /fast-forward undone/);
    assert.equal(ok(work, ["rev-parse", "HEAD"]), head, `master must not stay on ${m}`);
  });

  test("review2 L: a `git merge --squash` commit (and any direct commit) on master is refused by pre-commit; unit branches and good squashes commit", () => {
    const { work } = freshRepo();
    const head = ok(work, ["rev-parse", "HEAD"]);
    ok(work, ["checkout", "-q", "-b", "unit-sq"]);
    write(work, "server/x.mjs", BROKEN);
    commitAll(work, "bad (WIP commit on a unit branch is not gated)");
    ok(work, ["checkout", "-q", "master"]);
    const sq = run(work, ["merge", "--squash", "unit-sq"]);
    assert.equal(sq.code, 0, sq.err);
    assert.equal(ok(work, ["rev-parse", "HEAD"]), head, "--squash does not move HEAD");
    const c = run(work, ["commit", "-q", "-m", "squash unit-sq"]);
    assert.notEqual(c.code, 0);
    assert.match(c.err, /vs syntax gate \(idea-2854\): refusing to commit to refs\/heads\/master/);
    assert.match(c.err, /server\/x\.mjs:2 {2}SyntaxError/);
    assert.match(c.err, /stage them, and commit again/);
    assert.equal(ok(work, ["rev-parse", "HEAD"]), head, "nothing landed on master");
    write(work, "server/x.mjs", GOOD);
    ok(work, ["add", "server/x.mjs"]);
    const g = run(work, ["commit", "-q", "-m", "squash unit-sq (fixed)"]);
    assert.equal(g.code, 0, g.err);
    assert.notEqual(ok(work, ["rev-parse", "HEAD"]), head);
  });

  test("review2 L: the master pre-commit gate fails closed on a git error", async () => {
    const { work } = freshRepo({ hooks: false });
    const git = (args) => {
      if (args[0] === "symbolic-ref") return "refs/heads/master\n";
      throw new Error("fatal: boom");
    };
    const r = await checkMergeSyntax({ cwd: work, git, action: "commit to", retry: "Fix and commit again" });
    assert.equal(r.ok, false);
    assert.match(r.message, /refusing to commit to refs\/heads\/master: could not check[\s\S]*boom \(fail closed\)/);
    assert.match(r.message, /Fix and commit again/);
  });

  test("M2: a .js under a package.json with no \"type\" must parse as CommonJS; ESM syntax there is refused with a hint", async () => {
    const { work } = freshRepo({ hooks: false });
    const base = ok(work, ["rev-parse", "HEAD"]);
    write(work, "plain/package.json", JSON.stringify({ name: "plain" }));
    write(work, "plain/esm.js", "export const x = 1;\n");
    write(work, "plain/cjs.js", "module.exports = { x: 1 };\n");
    const tip = commitAll(work, "typeless");
    const r = await checkPushedSyntax({ localSha: tip, exclude: [base], cwd: work });
    assert.equal(r.checked, 2);
    assert.deepEqual(r.failures.map((f) => f.path), ["plain/esm.js"]);
    assert.match(r.failures[0].message, /no package\.json "type": checked as CommonJS/);
  });

  test("L2: a symlinked .mjs is checked as its in-repo target; outside-repo targets, submodules and listing gaps fail closed", async () => {
    const { work } = freshRepo({ hooks: false });
    const base = ok(work, ["rev-parse", "HEAD"]);
    write(work, "src/real-bad.txt", BROKEN);
    write(work, "src/real-good.mjs", GOOD);
    symlinkSync("real-bad.txt", join(work, "src/bad-link.mjs"));
    symlinkSync("real-good.mjs", join(work, "src/good-link.mjs"));
    symlinkSync("/etc/hostname", join(work, "src/out-link.mjs"));
    const tip = commitAll(work, "links");
    const r = await checkPushedSyntax({ localSha: tip, exclude: [base], cwd: work });
    const by = Object.fromEntries(r.failures.map((f) => [f.path, f.message]));
    assert.deepEqual(Object.keys(by).sort(), ["src/bad-link.mjs", "src/out-link.mjs"]);
    assert.match(by["src/bad-link.mjs"], /SyntaxError[\s\S]*symlink to src\/real-bad\.txt/);
    assert.match(by["src/out-link.mjs"], /symlink points outside the repo[\s\S]*fail closed/);

    const entries = new Map([["sub.js", { mode: "160000", sha: "c".repeat(40) }]]);
    const r2 = await checkEntries({ paths: ["sub.js", "gone.mjs"], entries, cwd: work });
    assert.deepEqual(r2.failures.map((f) => [f.path, /fail closed/.test(f.message)]), [["sub.js", true], ["gone.mjs", true]]);
  });

  test("L2: run from a subdirectory (vs push-guard check), listings stay full-tree and root-relative", async () => {
    const { work } = freshRepo({ hooks: false });
    const base = ok(work, ["rev-parse", "HEAD"]);
    write(work, "cli/vs.mjs", BROKEN);
    const tip = commitAll(work, "broken");
    const r = await checkPushedSyntax({ localSha: tip, exclude: [base], cwd: join(work, "legacy") });
    assert.deepEqual(r.failures.map((f) => f.path), ["cli/vs.mjs"]);
  });

  test("L1: refs/heads/main is gated; vs.verdictOverride does not waive syntax; odd names (quote, leading dash) are named", () => {
    const { work, origin } = freshRepo();
    const name = `-x "q" it.mjs`;
    write(work, `odd/${name}`, BROKEN);
    const tip = commitAll(work, "odd name", { noVerify: true });
    const r = run(work, ["-c", `vs.verdictOverride=${tip}`, "push", "origin", "HEAD:refs/heads/main"]);
    assert.notEqual(r.code, 0);
    assert.match(r.err, /refusing to push refs\/heads\/main/);
    assert.ok(r.err.includes(`odd/${name}:2`), r.err);
    assert.equal(run(origin, ["rev-parse", "--verify", "-q", "refs/heads/main"]).code, 1, "main was not created");
    const r2 = run(work, ["push", "origin", "master"], { VS_VERDICT_OVERRIDE: tip });
    assert.notEqual(r2.code, 0);
    assert.match(r2.err, /vs syntax gate/);
  });

  test("L1: a conflicted merge whose resolution does not parse is refused at the final git commit (pre-commit)", () => {
    const { work } = freshRepo();
    ok(work, ["checkout", "-q", "-b", "feat-c"]);
    write(work, "cli/vs.mjs", "export const ok = 2;\n");
    commitAll(work, "theirs");
    ok(work, ["checkout", "-q", "master"]);
    write(work, "cli/vs.mjs", "export const ok = 3;\n");
    const head = commitAll(work, "ours");
    assert.notEqual(run(work, ["merge", "-m", "Merge feat-c (@alp c)", "feat-c"]).code, 0, "conflict expected");
    write(work, "cli/vs.mjs", BROKEN);
    ok(work, ["add", "cli/vs.mjs"]);
    const c = run(work, ["commit", "-q", "--no-edit"]);
    assert.notEqual(c.code, 0);
    assert.match(c.err, /refusing to merge into refs\/heads\/master[\s\S]*cli\/vs\.mjs:2/);
    assert.equal(ok(work, ["rev-parse", "HEAD"]), head);
    write(work, "cli/vs.mjs", "export const ok = 4;\n");
    ok(work, ["add", "cli/vs.mjs"]);
    assert.equal(run(work, ["commit", "-q", "--no-edit"]).code, 0);
    assert.match(readFileSync(join(work, "cli/vs.mjs"), "utf8"), /ok = 4/);
  });

  test("L1: git errors and a missing node binary fail closed", async () => {
    const { work } = freshRepo({ hooks: false });
    const res = await checkPush({
      updates: [{ localRef: "refs/heads/master", localSha: "a".repeat(40), remoteRef: "refs/heads/master", remoteSha: "b".repeat(40) }],
      cwd: work,
      git: () => { throw new Error("fatal: not a git repository"); },
    });
    assert.equal(res.ok, false);
    const viaGate = await failClosed(() => checkStagedSyntax({ cwd: work, git: () => { throw new Error("fatal: index locked"); } }), "syntax gate");
    assert.deepEqual([viaGate.ok, /index locked \(fail closed\)/.test(viaGate.error)], [false, true]);
    const m = await nodeCheck(Buffer.from(GOOD), "module", { nodeBin: join(tmp, "no-such-node") });
    assert.equal(m.ok, false);
    assert.match(m.text, /cannot run node --check/);
  });
});
