// idea-518 part B, Tier A R2 (H1): git-refs-fs never answers a stale or guessed sha. Whenever the .git files can't answer
// the way git would (locked/unreadable file, half-written or empty loose ref, a .lock beside a ref, symref chain past the
// hop cap, malformed packed-refs) it returns null, and every caller treats null as "ask git", never as "no refs".
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { gitCheckoutKind, gitDirsFs, readHeadFs, resolveRefsFs } from "../server/git-refs-fs.mjs";
import { _resetGitHelperCaches, gitHelperStats, gitUnitBranchState, inspectGitSpawnState } from "../server/hooks/agent-duties.ts";
import { createWorktreeAutoSweep } from "../server/worktree-autosweep.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vs-grf-"));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "master");
  git(repo, "config", "user.email", "t@example.invalid");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-q", "-m", "init");
  const wt = path.join(dir, "wt");
  git(repo, "worktree", "add", "-q", "-b", "unit-x", wt);
  fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
  git(wt, "add", "b.txt");
  git(wt, "commit", "-q", "-m", "unit work");
  const gitDir = path.join(repo, ".git");
  return { dir, repo, wt, gitDir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const errno = (code) => Object.assign(new Error(`${code}: simulated`), { code });

/** Make fs.promises.readFile throw `code` for paths matching `match` (git-refs-fs calls through the shared promises object). */
function failReads(t, match, code) {
  const orig = fs.promises.readFile;
  t.mock.method(fs.promises, "readFile", function (p, ...rest) {
    if (match(String(p))) return Promise.reject(errno(code));
    return orig.call(this, p, ...rest);
  });
}

test("H1: half-written or empty loose ref over packed-refs answers null, not the stale packed sha", async (t) => {
  const r = makeRepo();
  t.after(r.cleanup);
  const dirs = await gitDirsFs(r.repo);
  git(r.repo, "pack-refs", "--all");
  const packedMaster = git(r.repo, "rev-parse", "master");
  assert.equal((await resolveRefsFs(dirs, ["refs/heads/master"])).get("refs/heads/master"), packedMaster, "packed only");

  const loose = path.join(r.gitDir, "refs", "heads", "master");
  for (const junk of ["deadbeef\n", "", "\n", "ref: \n", packedMaster.slice(0, 20)]) {
    fs.writeFileSync(loose, junk);
    assert.equal(await resolveRefsFs(dirs, ["refs/heads/master"]), null, `loose ${JSON.stringify(junk)} -> null`);
  }
  fs.writeFileSync(loose, `${packedMaster.toUpperCase()}\n`);
  assert.equal((await resolveRefsFs(dirs, ["refs/heads/master"])).get("refs/heads/master"), packedMaster, "upper-case sha accepted, lower-cased");
  fs.rmSync(loose);
  assert.equal((await resolveRefsFs(dirs, ["refs/heads/master"])).get("refs/heads/master"), packedMaster, "gone again: packed");
});

test("H1: a .lock beside HEAD, a loose ref or packed-refs answers null", async (t) => {
  const r = makeRepo();
  t.after(r.cleanup);
  const dirs = await gitDirsFs(r.repo);
  const wtDirs = await gitDirsFs(r.wt);
  const ok = await resolveRefsFs(dirs, ["refs/heads/master", "refs/heads/unit-x"]);
  assert.equal(ok.size, 2);

  const masterLock = path.join(r.gitDir, "refs", "heads", "master.lock");
  fs.writeFileSync(masterLock, "");
  assert.equal(await resolveRefsFs(dirs, ["refs/heads/master"]), null, "<ref>.lock");
  assert.ok(await resolveRefsFs(dirs, ["refs/heads/unit-x"]), "other refs unaffected");
  fs.rmSync(masterLock);

  const headLock = path.join(wtDirs.gitDir, "HEAD.lock");
  fs.writeFileSync(headLock, "");
  assert.equal(await readHeadFs(wtDirs), null, "HEAD.lock -> readHeadFs null");
  assert.equal(await resolveRefsFs(wtDirs, ["HEAD"]), null, "HEAD.lock -> resolveRefsFs(HEAD) null");
  fs.rmSync(headLock);
  assert.deepEqual(await readHeadFs(wtDirs), { branch: "unit-x" });

  git(r.repo, "pack-refs", "--all");
  const packedLock = path.join(r.gitDir, "packed-refs.lock");
  fs.writeFileSync(packedLock, "");
  assert.equal(await resolveRefsFs(dirs, ["refs/heads/master"]), null, "packed-refs.lock while the ref is only packed");
  fs.rmSync(packedLock);
  assert.ok((await resolveRefsFs(dirs, ["refs/heads/master"])).get("refs/heads/master"));
});

test("H1: locked/unreadable loose ref, packed-refs, HEAD, .git or commondir answer null (never an empty Map)", async (t) => {
  const r = makeRepo();
  t.after(r.cleanup);
  const dirs = await gitDirsFs(r.repo);
  const wtDirs = await gitDirsFs(r.wt);
  git(r.repo, "pack-refs", "--all");
  const isPacked = (p) => path.basename(p) === "packed-refs";
  const isLooseMaster = (p) => p.endsWith(path.join("refs", "heads", "master"));

  await t.test("packed-refs EBUSY", async (t) => {
    failReads(t, isPacked, "EBUSY");
    const got = await resolveRefsFs(dirs, ["refs/heads/master"]);
    assert.equal(got, null, "locked packed-refs is not an empty Map");
  });
  await t.test("packed-refs EACCES", async (t) => {
    failReads(t, isPacked, "EACCES");
    assert.equal(await resolveRefsFs(dirs, ["refs/heads/master", "refs/heads/nope"]), null);
  });
  await t.test("loose ref EPERM does not fall through to packed-refs", async (t) => {
    fs.writeFileSync(path.join(r.gitDir, "refs", "heads", "master"), `${git(r.repo, "rev-parse", "master")}\n`);
    failReads(t, isLooseMaster, "EPERM");
    assert.equal(await resolveRefsFs(dirs, ["refs/heads/master"]), null);
  });
  await t.test("HEAD EBUSY", async (t) => {
    failReads(t, (p) => path.basename(p) === "HEAD", "EBUSY");
    assert.equal(await readHeadFs(wtDirs), null);
  });
  await t.test("commondir EBUSY does not pass the worktree gitdir off as the common dir", async (t) => {
    failReads(t, (p) => path.basename(p) === "commondir", "EBUSY");
    assert.equal(await gitDirsFs(r.wt), null);
  });
  await t.test(".git stat EPERM does not walk up into an enclosing repo", async (t) => {
    const inner = path.join(r.repo, "sub");
    fs.mkdirSync(path.join(inner, ".git"), { recursive: true });
    const orig = fs.promises.stat;
    t.mock.method(fs.promises, "stat", function (p, ...rest) {
      if (String(p) === path.join(inner, ".git")) return Promise.reject(errno("EPERM"));
      return orig.call(this, p, ...rest);
    });
    assert.equal(await gitDirsFs(inner), null);
  });
  await t.test("malformed packed-refs line", async () => {
    const packedPath = path.join(r.gitDir, "packed-refs");
    const good = fs.readFileSync(packedPath, "utf8");
    fs.writeFileSync(packedPath, `${good}deadbeef refs/heads/half\n`);
    assert.equal(await resolveRefsFs(dirs, ["refs/heads/unit-x"]), null);
    fs.writeFileSync(packedPath, good);
    assert.ok(await resolveRefsFs(dirs, ["refs/heads/unit-x"]));
  });
});

test("H1: symref chains resolve within the cap, answer null past it, and unsafe targets are refused", async (t) => {
  const r = makeRepo();
  t.after(r.cleanup);
  const dirs = await gitDirsFs(r.repo);
  const heads = path.join(r.gitDir, "refs", "heads");
  const master = git(r.repo, "rev-parse", "master");
  fs.writeFileSync(path.join(heads, "c0"), "ref: refs/heads/c1\n");
  fs.writeFileSync(path.join(heads, "c1"), "ref: refs/heads/master\n");
  assert.equal((await resolveRefsFs(dirs, ["refs/heads/c0"])).get("refs/heads/c0"), master, "2-hop chain");
  assert.equal((await resolveRefsFs(dirs, ["refs/heads/c0"])).get("refs/heads/c0"), git(r.repo, "rev-parse", "refs/heads/c0"));

  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(heads, `s${i}`), `ref: refs/heads/s${i + 1}\n`);
  fs.writeFileSync(path.join(heads, "s5"), `${master}\n`);
  assert.equal(await resolveRefsFs(dirs, ["refs/heads/s0"]), null, "hop cap exhausted -> null, not missing");
  assert.equal((await resolveRefsFs(dirs, ["refs/heads/s1"])).get("refs/heads/s1"), master, "4 symref hops + the sha fits the cap");

  fs.writeFileSync(path.join(heads, "evil"), "ref: refs/../../../outside\n");
  assert.equal(await resolveRefsFs(dirs, ["refs/heads/evil"]), null, "target escaping refs/");
  fs.writeFileSync(path.join(heads, "evil"), "ref: refs/heads\\..\\..\\HEAD\n");
  assert.equal(await resolveRefsFs(dirs, ["refs/heads/evil"]), null, "backslash target");
  assert.equal(await resolveRefsFs(dirs, ["refs/heads/../HEAD"]), null, "caller-supplied unsafe name");

  const missing = await resolveRefsFs(dirs, ["refs/heads/nope", "refs/heads/master"]);
  assert.ok(missing, "a missing ref is still an answer (left out), not null");
  assert.equal(missing.has("refs/heads/nope"), false);
  assert.equal(missing.get("refs/heads/master"), master);
});

test("H1: slash refs (feat/x) resolve loose and packed, HEAD on a slash branch, the dir name itself is missing", async (t) => {
  const r = makeRepo();
  t.after(r.cleanup);
  git(r.wt, "checkout", "-q", "-b", "feat/x");
  git(r.repo, "branch", "team/lane/unit-y", "master");
  const dirs = await gitDirsFs(r.repo);
  const wtDirs = await gitDirsFs(r.wt);
  assert.deepEqual(await readHeadFs(wtDirs), { branch: "feat/x" });
  const want = ["refs/heads/feat/x", "refs/heads/team/lane/unit-y", "refs/heads/feat"];
  const loose = await resolveRefsFs(dirs, want);
  assert.equal(loose.get(want[0]), git(r.repo, "rev-parse", "feat/x"));
  assert.equal(loose.get(want[1]), git(r.repo, "rev-parse", "team/lane/unit-y"));
  assert.equal(loose.has(want[2]), false, "refs/heads/feat is a directory, not a ref");
  git(r.repo, "pack-refs", "--all");
  const packed = await resolveRefsFs(dirs, want);
  assert.deepEqual([...packed], [...loose], "packed answers match loose");
  assert.equal((await resolveRefsFs(wtDirs, ["HEAD"])).get("HEAD"), git(r.wt, "rev-parse", "HEAD"));
});

test("H1 callers: null from git-refs-fs makes the duties sweep, spawn snapshot and auto-sweep ask git", async (t) => {
  const r = makeRepo();
  t.after(r.cleanup);
  git(r.repo, "pack-refs", "--all");
  const loose = path.join(r.gitDir, "refs", "heads", "master");
  fs.writeFileSync(loose, "deadbeef"); // half-written: the fs path must not use the stale packed master

  _resetGitHelperCaches();
  const before = gitHelperStats.unitBranchGit;
  await gitUnitBranchState(r.wt);
  assert.ok(gitHelperStats.unitBranchGit > before, "gitUnitBranchState fell back to git");

  // inspectGitSpawnState: no fingerprint -> no cache hit, git runs every time.
  fs.rmSync(loose);
  const headLock = path.join((await gitDirsFs(r.wt)).gitDir, "HEAD.lock");
  _resetGitHelperCaches();
  await inspectGitSpawnState(r.wt, { timeoutMs: 30_000 });
  const afterFirst = gitHelperStats.spawnStateGit;
  assert.ok(afterFirst >= 1);
  await inspectGitSpawnState(r.wt, { timeoutMs: 30_000 });
  assert.equal(gitHelperStats.spawnStateGit, afterFirst, "readable .git: cache hit");
  fs.writeFileSync(path.join(r.gitDir, "packed-refs.lock"), "");
  await inspectGitSpawnState(r.wt, { timeoutMs: 30_000 });
  assert.ok(gitHelperStats.spawnStateGit > afterFirst, "packed-refs.lock: no fingerprint, git asked again");
  fs.rmSync(path.join(r.gitDir, "packed-refs.lock"));
  assert.equal(fs.existsSync(headLock), false);

  // Auto-sweep default readRefs: locked packed-refs -> for-each-ref (not an empty Map that skips the repo silently).
  await t.test("auto-sweep", async (t) => {
    failReads(t, (p) => path.basename(p) === "packed-refs", "EBUSY");
    const seen = [];
    const sweep = createWorktreeAutoSweep({
      root: r.dir,
      listAgents: async () => [],
      log: () => {},
      runHeavy: async (name) => (name === "repos" ? [{ repo: { name: "r", repoRoot: r.repo }, def: { name: "master", refs: ["refs/heads/master"] } }] : { results: [] }),
      yieldLoop: async () => {},
      gitAsync: async (args) => (seen.push(args[0]), null),
    });
    await sweep.tick();
    assert.deepEqual(seen, ["for-each-ref"]);
  });
});

test("idea-3632: gitDirsFs ignores a stray empty .git dir (no HEAD) and respects GIT_CEILING_DIRECTORIES", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "vs-git-ceil-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // Empty stray .git (like the Dec 23 ~/.cache/vibesquad-tmp/.git incident).
  fs.mkdirSync(path.join(base, ".git"));
  const child = path.join(base, "sub", "project");
  fs.mkdirSync(child, { recursive: true });
  assert.equal(await gitDirsFs(child, { env: {} }), null, "empty .git without HEAD is ignored");

  // Even a real repo in an enclosing temp dir is not leaked past GIT_CEILING_DIRECTORIES.
  fs.writeFileSync(path.join(base, ".git", "HEAD"), "ref: refs/heads/master\n");
  assert.ok(await gitDirsFs(child, { env: {} }), "without ceiling, enclosing real .git is found");
  const ceil = path.join(base, "sub");
  assert.equal(await gitDirsFs(child, { env: { GIT_CEILING_DIRECTORIES: ceil } }), null, "ceiling stops upward walk");
  assert.equal(
    (await gitDirsFs(base, { env: { GIT_CEILING_DIRECTORIES: base } }))?.gitDir,
    path.join(base, ".git"),
    "git never excludes the starting directory itself",
  );
  assert.equal(
    (await gitDirsFs(ceil, { env: { GIT_CEILING_DIRECTORIES: ceil } }))?.gitDir,
    path.join(base, ".git"),
    "ceiling on the starting directory does not block walking past it to an enclosing repo",
  );

  // A repo created INSIDE a subdir below the ceiling is still found.
  fs.mkdirSync(path.join(child, ".git"), { recursive: true });
  fs.writeFileSync(path.join(child, ".git", "HEAD"), "ref: refs/heads/main\n");
  const inner = await gitDirsFs(child, { env: { GIT_CEILING_DIRECTORIES: ceil } });
  assert.equal(inner?.gitDir, path.join(child, ".git"));

  // w17 L5: ceiling matches across symlinks (realpath of both ceiling and walked dirs).
  const noRepoChild = path.join(base, "sub", "plain");
  fs.mkdirSync(noRepoChild, { recursive: true });
  const linkCeil = path.join(base, "sub-link");
  fs.symlinkSync(ceil, linkCeil, process.platform === "win32" ? "junction" : "dir");
  assert.equal(await gitDirsFs(noRepoChild, { env: { GIT_CEILING_DIRECTORIES: linkCeil } }), null, "symlinked ceiling stops upward walk");
  assert.equal(await gitDirsFs(path.join(linkCeil, "plain"), { env: { GIT_CEILING_DIRECTORIES: ceil } }), null, "realpath ceiling stops walk from symlinked cwd");
});

test("idea-1423 M3: gitCheckoutKind classifies a submodule of a linked worktree as worktree; main checkout submodule stays main-checkout", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "vs-gck-sub-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const libSrc = path.join(base, "lib-src");
  fs.mkdirSync(libSrc);
  git(libSrc, "init", "-q", "-b", "main");
  git(libSrc, "config", "user.email", "t@example.invalid");
  git(libSrc, "config", "user.name", "t");
  fs.writeFileSync(path.join(libSrc, "lib.txt"), "v1\n");
  git(libSrc, "add", ".");
  git(libSrc, "commit", "-q", "-m", "lib init");

  const host = path.join(base, "host");
  const hostWt = path.join(base, "wt");
  fs.mkdirSync(host);
  git(host, "init", "-q", "-b", "main");
  git(host, "config", "user.email", "t@example.invalid");
  git(host, "config", "user.name", "t");
  fs.writeFileSync(path.join(host, "app.txt"), "app\n");
  git(host, "add", ".");
  git(host, "commit", "-q", "-m", "host init");
  git(host, "-c", "protocol.file.allow=always", "submodule", "add", "-q", libSrc, "lib");
  git(host, "commit", "-q", "-m", "add submodule");
  git(host, "worktree", "add", "-q", "-b", "wt", hostWt);
  git(hostWt, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q");

  const mainSub = await gitCheckoutKind(path.join(host, "lib"));
  assert.equal(mainSub.kind, "main-checkout");
  const wtSub = await gitCheckoutKind(path.join(hostWt, "lib"));
  assert.equal(wtSub.kind, "worktree");
  assert.equal(wtSub.repoRoot, fs.realpathSync(host));
  assert.equal(wtSub.worktreeRoot, fs.realpathSync(path.join(hostWt, "lib")));
  assert.equal((await gitCheckoutKind(hostWt)).kind, "worktree");

  // Slash-named submodule (libs/foo) and nested submodule (libs/foo -> vendor/bar) inside a linked worktree.
  const innerSrc = path.join(base, "inner-src");
  fs.mkdirSync(innerSrc);
  git(innerSrc, "init", "-q", "-b", "main");
  git(innerSrc, "config", "user.email", "t@example.invalid");
  git(innerSrc, "config", "user.name", "t");
  fs.writeFileSync(path.join(innerSrc, "in.txt"), "in\n");
  git(innerSrc, "add", ".");
  git(innerSrc, "commit", "-q", "-m", "inner init");
  const outerSrc = path.join(base, "outer-src");
  fs.mkdirSync(outerSrc);
  git(outerSrc, "init", "-q", "-b", "main");
  git(outerSrc, "config", "user.email", "t@example.invalid");
  git(outerSrc, "config", "user.name", "t");
  git(outerSrc, "-c", "protocol.file.allow=always", "submodule", "add", "-q", innerSrc, "vendor/bar");
  git(outerSrc, "commit", "-q", "-m", "add nested submodule");
  git(host, "-c", "protocol.file.allow=always", "submodule", "add", "-q", outerSrc, "libs/foo");
  git(host, "commit", "-q", "-m", "add slash submodule");
  git(hostWt, "merge", "--ff-only", "-q", "main");
  git(hostWt, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive", "-q");

  assert.equal((await gitCheckoutKind(path.join(host, "libs/foo"))).kind, "main-checkout");
  const wtSlash = await gitCheckoutKind(path.join(hostWt, "libs/foo"));
  assert.equal(wtSlash.kind, "worktree");
  assert.equal(wtSlash.repoRoot, fs.realpathSync(host));
  const wtNested = await gitCheckoutKind(path.join(hostWt, "libs/foo/vendor/bar"));
  assert.equal(wtNested.kind, "worktree");
  assert.equal(wtNested.repoRoot, fs.realpathSync(host));

  // M1 repro: a plain checkout (.git dir) or a separate-git-dir repo under a crafted worktrees/W/modules path
  // stays main-checkout.
  const crafted = path.join(base, "X", "worktrees", "W", "modules", "proj");
  fs.mkdirSync(crafted, { recursive: true });
  fs.writeFileSync(path.join(base, "X", "worktrees", "W", "HEAD"), "ref: refs/heads/wt\n");
  fs.writeFileSync(path.join(base, "X", "worktrees", "W", "commondir"), "../../elsewhere\n");
  git(crafted, "init", "-q", "-b", "main");
  assert.equal((await gitCheckoutKind(crafted)).kind, "main-checkout");

  // Crafted separate-git-dir nested under a gitdir with HEAD (not inside a modules/ pair).
  const fakeParentGitDir = path.join(base, "X", "worktrees", "W", "modules", "holder");
  const sepGit = path.join(fakeParentGitDir, "sub", "sep-git");
  const sepWork = path.join(base, "sep-work");
  fs.mkdirSync(path.join(fakeParentGitDir, "sub"), { recursive: true });
  fs.writeFileSync(path.join(fakeParentGitDir, "HEAD"), "ref: refs/heads/main\n");
  git(base, "init", "-q", `-b`, "main", `--separate-git-dir=${sepGit}`, sepWork);
  assert.equal((await gitCheckoutKind(sepWork)).kind, "main-checkout");

  // Crafted separate-git-dir under a working tree checkout containing .git.
  const fakeCheckout = path.join(base, "X", "worktrees", "W", "modules", "wt-dir");
  fs.mkdirSync(path.join(fakeCheckout, ".git"), { recursive: true });
  const sepGit2 = path.join(fakeCheckout, "other-git");
  const sepWork2 = path.join(base, "sep-work-2");
  git(base, "init", "-q", "-b", "main", `--separate-git-dir=${sepGit2}`, sepWork2);
  assert.equal((await gitCheckoutKind(sepWork2)).kind, "main-checkout");
});
