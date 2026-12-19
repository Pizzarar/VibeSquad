// idea-2854 syntax gate: server/syntax-guard.mjs, run by .githooks/pre-push (push-guard checkPush) and .githooks/pre-merge-commit.
// A changed .mjs/.js/.cjs that fails `node --check` can't be pushed to, or merged into, master/main.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";

import { checkPushedSyntax, checkStagedSyntax, formatSyntaxRefusal, nodeCheck, parseCheckError, parseEntries, pushedJsPaths } from "../server/syntax-guard.mjs";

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
function run(cwd, args) {
  const r = spawnSync("git", args, { cwd, env: env(), encoding: "utf8" });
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
function commitAll(work, msg) {
  ok(work, ["add", "-A"]);
  ok(work, ["commit", "-q", "-m", msg]);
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

  test("parseEntries keeps regular files only (no symlinks/submodules), stage 0 for the index", () => {
    const tree = ["100644 blob aaa\ta b.mjs", "120000 blob bbb\tlink.mjs", "160000 commit ccc\tsub", "100755 blob ddd\tbin/x.js"].join("\0");
    assert.deepEqual([...parseEntries(tree).keys()], ["a b.mjs", "bin/x.js"]);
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
    commitAll(work, "broken help line");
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
