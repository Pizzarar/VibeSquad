import "./setup/hermetic.mjs";
import "./setup/worktree-runner.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { cpSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { TRACKED_ENTRIES, guardIgnoresDirt, parseSyncArgv, pruneStaleTipWorktrees, removeTempWorktree, runSync, syncRuntimeDir, syncSkipReason, trackedRuntimeFiles } from "../server/sync-runtime.mjs";
import { guardHandler } from "../server/safe-handler.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";

const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "vs-sync-")); tmpDirs.push(d); return d; };

function repo() {
  const dir = tmp();
  git(dir, "init", "-q", "-b", "master");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "a.txt"), "a");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  return dir;
}

test("sync allowed on clean master in the main checkout", () => {
  assert.equal(syncSkipReason(repo()), null);
});

test("sync skipped on a unit branch, dirty tree, and linked worktree; force overrides", () => {
  const dir = repo();
  writeFileSync(join(dir, "b.txt"), "b");
  assert.equal(syncSkipReason(dir), null, "untracked files (other lanes' docs) don't block the sync");
  writeFileSync(join(dir, "a.txt"), "changed");
  assert.match(syncSkipReason(dir), /not clean/);
  assert.equal(syncSkipReason(dir, { force: true }), null);
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "b");
  const wt = join(tmp(), "wt");
  git(dir, "worktree", "add", "-q", wt, "-b", "unit-x", "master");
  assert.match(syncSkipReason(wt), /linked worktree/);
  git(dir, "checkout", "-q", "-b", "unit-y");
  assert.match(syncSkipReason(dir), /unit-y/);
  assert.equal(syncSkipReason(wt, { force: true }), null);
});

// The CLI syncs the checkout it lives in. Copy server/ + runner/ into a temp repo on a unit branch so the skip guard fires whatever
// branch the real checkout is on (on clean master it would otherwise create + seed a runtime and build).
function nonMasterCopy() {
  const dir = tmp();
  for (const d of ["server", "runner"]) cpSync(join(import.meta.dirname, "..", d), join(dir, d), { recursive: true });
  git(dir, "init", "-q", "-b", "unit-x");
  return join(dir, "server", "sync-runtime.mjs");
}

test("CLI prints a one-line skip and exits 0 for a non-master checkout", () => {
  const out = execFileSync(process.execPath, [nonMasterCopy()], { encoding: "utf8", env: { ...process.env, VIBESQUAD_SYNC_FORCE: "", LOCALAPPDATA: tmp(), VIBESQUAD_RUNTIME_DIR: tmp() } });
  assert.ok(out.split("\n").filter(Boolean).length <= 1);
});

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test("guardHandler turns sync and async throws into 500 and the server keeps answering", async () => {
  const { server, base } = await listen(
    guardHandler(async (req, res) => {
      if (req.url === "/sync") throw new ReferenceError("readBuildStamp is not defined");
      if (req.url === "/async") return Promise.reject(new Error("boom"));
      res.end("ok");
    }, () => {}),
  );
  try {
    assert.equal((await fetch(`${base}/sync`)).status, 500);
    assert.equal((await fetch(`${base}/async`)).status, 500);
    assert.equal(await (await fetch(`${base}/fine`)).text(), "ok");
  } finally {
    server.close();
  }
});

test("/api/desktop/update.json answers JSON, and a failing handler behind the guard answers 500", async () => {
  const api = createVibesquadMiddleware(process.cwd());
  const { server, base } = await listen(guardHandler((req, res) => api(req, res, () => { res.statusCode = 404; res.end(); }), () => {}));
  try {
    const r = await fetch(`${base}/__vibesquad/desktop/update.json`);
    assert.ok(r.status === 200 || r.status === 401, `status ${r.status}`);
    assert.notEqual(r.status, 500);
  } finally {
    server.close();
  }
  const boom = await listen(guardHandler(() => { throw new ReferenceError("readBuildStamp is not defined"); }, () => {}));
  try {
    assert.equal((await fetch(`${boom.base}/__vibesquad/desktop/update.json`)).status, 500);
  } finally {
    boom.server.close();
  }
});

// idea-401 (PLAN_INBOX_TOP3_1120 T2): docs/-only, artifacts/-only and untracked-only dirt no longer needs --force.
test("idea-401: docs/, artifacts/ and untracked dirt don't block the sync; a dirty server/*.mjs still does", () => {
  const dir = repo();
  mkdirSync(join(dir, "docs"), { recursive: true });
  mkdirSync(join(dir, "artifacts"), { recursive: true });
  mkdirSync(join(dir, "server"), { recursive: true });
  writeFileSync(join(dir, "docs", "SPEC.md"), "v1");
  writeFileSync(join(dir, "artifacts", "shot.txt"), "v1");
  writeFileSync(join(dir, "server", "a.mjs"), "export const a = 1;\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "tracked docs, artifacts, server");

  writeFileSync(join(dir, "docs", "x.md"), "untracked");
  assert.equal(syncSkipReason(dir), null, "untracked docs/x.md");
  writeFileSync(join(dir, "docs", "SPEC.md"), "v2 (another lane's uncommitted edit)");
  assert.equal(syncSkipReason(dir), null, "tracked docs/ edit");
  writeFileSync(join(dir, "artifacts", "shot.txt"), "v2");
  git(dir, "add", "artifacts/shot.txt");
  assert.equal(syncSkipReason(dir), null, "staged artifacts/ edit");
  writeFileSync(join(dir, "server", "b.mjs"), "untracked");
  assert.equal(syncSkipReason(dir), null, "untracked-only outside docs/ is ignored as before");

  writeFileSync(join(dir, "server", "a.mjs"), "export const a = 2;\n");
  assert.match(syncSkipReason(dir), /^working tree not clean \(server\/a\.mjs\)$/, "a dirty server/*.mjs still refuses, mixed with docs dirt");
  git(dir, "checkout", "-q", "--", "server/a.mjs");
  assert.equal(syncSkipReason(dir), null);
  git(dir, "rm", "-q", "--cached", "docs/SPEC.md");
  assert.equal(syncSkipReason(dir), null, "a staged docs/ delete");
  git(dir, "mv", "a.txt", "docs/a.txt");
  assert.match(syncSkipReason(dir), /not clean \(a\.txt\)/, "a rename out of the root counts its source side");
  assert.equal(guardIgnoresDirt("docsx/a.md"), false, "a prefix, not a substring");
  assert.equal(guardIgnoresDirt("public/THIRD-PARTY-LICENSES.txt"), true);
});

test("idea-401: runSync with an untracked docs/x.md and an edited tracked doc syncs into the runtime", () => {
  const dir = repo();
  mkdirSync(join(dir, "server"), { recursive: true });
  mkdirSync(join(dir, "docs", "skills"), { recursive: true });
  writeFileSync(join(dir, "server", "a.mjs"), "export const a = 1;\n");
  writeFileSync(join(dir, "docs", "SPEC.md"), "v1");
  writeFileSync(join(dir, "docs", "skills", "recipe.md"), "tracked recipe");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "server + docs");
  writeFileSync(join(dir, "docs", "x.md"), "untracked");
  writeFileSync(join(dir, "docs", "SPEC.md"), "v2");
  const lad = tmp();
  const runtime = join(lad, "VibeSquad", "runtime");
  mkdirSync(runtime, { recursive: true });
  const lines = [];
  const env = { LOCALAPPDATA: lad, VIBESQUAD_HOME: tmp(), VIBESQUAD_RUNTIME_DIR: runtime };
  const res = runSync({ repoRoot: dir, env, log: (l) => lines.push(l) });
  assert.equal(res.synced, true, lines.join("\n"));
  assert.equal(readFileSync(join(runtime, "server", "a.mjs"), "utf8"), "export const a = 1;\n");
  assert.ok(!existsSync(join(runtime, "docs", "SPEC.md")));
  assert.ok(!existsSync(join(runtime, "docs", "x.md")));
  assert.equal(readFileSync(join(runtime, "docs", "skills", "recipe.md"), "utf8"), "tracked recipe");
  assert.ok(!lines.some((l) => /skipped/.test(l)), lines.join("\n"));

  writeFileSync(join(dir, "server", "a.mjs"), "export const a = 2;\n");
  const res2 = runSync({ repoRoot: dir, env, log: (l) => lines.push(l) });
  assert.equal(res2.synced, false);
  assert.match(res2.skipped, /not clean \(server\/a\.mjs\)/);
  assert.equal(readFileSync(join(runtime, "server", "a.mjs"), "utf8"), "export const a = 1;\n", "the live runtime keeps the committed copy");
});

// idea-404 (PLAN_INBOX_TOP3_1121 I1): the runtime gets only what git tracks at the synced commit.
const put = (root, rel, text) => {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const read = (root, rel) => readFileSync(join(root, rel), "utf8");
const commitAll = (dir, msg) => {
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", msg);
  return git(dir, "rev-parse", "HEAD");
};
function trackedRepo() {
  const dir = repo();
  for (const [rel, text] of Object.entries({
    ".gitignore": "dist/\n", "server/a.mjs": "a1", "cli/vs.mjs": "c1", "runner/r.mjs": "r1", "public/p.txt": "p1",
    "scripts/restart-runtime.mjs": "rr1", "scripts/w1-scorecard.mjs": "w1", "scripts/other.mjs": "o1", "src/App.tsx": "ui",
  })) put(dir, rel, text);
  commitAll(dir, "runtime entries");
  put(dir, "dist/index.html", "built"); // gitignored build output
  return dir;
}
/** dist/ is gitignored build output here; a no-op build lets runSync stamp it as the build of HEAD. */
const okBuild = () => ({ ok: true });
function fakeInstall() {
  const lad = tmp();
  const runtime = join(lad, "VibeSquad", "runtime");
  mkdirSync(runtime, { recursive: true });
  const home = tmp();
  mkdirSync(join(home, "runner", "agents"), { recursive: true });
  return { runtime, env: { LOCALAPPDATA: lad, VIBESQUAD_HOME: home, VIBESQUAD_RUNTIME_DIR: runtime } };
}

test("idea-404: untracked files in server/, cli/, runner/, public/ never reach the runtime; tracked ones and dist/ do", () => {
  const dir = trackedRepo();
  for (const rel of ["server/scratch.mjs", "server/new/deep.mjs", "cli/tmp.mjs", "runner/x.log", "public/leak.txt", "scripts/untracked.mjs"]) put(dir, rel, "untracked");
  assert.equal(syncSkipReason(dir), null, "untracked-only dirt still doesn't block (T2)");
  const { runtime, env } = fakeInstall();
  const lines = [];
  const res = runSync({ repoRoot: dir, env, build: okBuild, log: (l) => lines.push(l) });
  assert.equal(res.synced, true, lines.join("\n"));
  for (const [rel, text] of [["server/a.mjs", "a1"], ["cli/vs.mjs", "c1"], ["runner/r.mjs", "r1"], ["public/p.txt", "p1"], ["scripts/restart-runtime.mjs", "rr1"], ["scripts/w1-scorecard.mjs", "w1"], ["dist/index.html", "built"]]) {
    assert.equal(read(runtime, rel), text, rel);
  }
  for (const rel of ["server/scratch.mjs", "server/new", "cli/tmp.mjs", "runner/x.log", "public/leak.txt", "scripts/untracked.mjs", "scripts/other.mjs", "src", ".gitignore"]) {
    assert.ok(!existsSync(join(runtime, rel)), `${rel} must not be synced`);
  }
  assert.match(lines.join("\n"), /synced .*git-tracked files only\)/);
  assert.deepEqual(trackedRuntimeFiles(dir, "HEAD"), ["cli/vs.mjs", "public/p.txt", "runner/r.mjs", "scripts/restart-runtime.mjs", "scripts/w1-scorecard.mjs", "server/a.mjs"]);
});

test("the Claude adapter imports from a freshly synced runtime", () => {
  const dir = repo();
  for (const entry of ["server", "runner"]) {
    cpSync(join(import.meta.dirname, "..", entry), join(dir, entry), { recursive: true });
  }
  commitAll(dir, "runtime source");
  const { runtime, env } = fakeInstall();
  const res = syncRuntimeDir(dir, { env });
  assert.equal(res.synced, true, res.error);
  execFileSync(process.execPath, ["--input-type=module", "-e", 'await import("./runner/adapters/claude.mjs")'], {
    cwd: runtime,
    stdio: "pipe",
  });
});

test("idea-496: package.json is synced so server-start reads the current version, not a stale one", () => {
  const dir = trackedRepo();
  put(dir, "package.json", JSON.stringify({ name: "vibesquad", version: "0.3.0" }));
  commitAll(dir, "bump 0.3.0");
  const { runtime, env } = fakeInstall();
  const res = syncRuntimeDir(dir, { env });
  assert.equal(res.synced, true);
  assert.equal(JSON.parse(read(runtime, "package.json")).version, "0.3.0");
  assert.ok(trackedRuntimeFiles(dir, "HEAD").includes("package.json"), "package.json is a tracked runtime entry");
});

test("idea-404: content comes from the synced commit, not the working tree (forced dirty edit, HEAD moving mid-sync)", () => {
  const dir = trackedRepo();
  const base = git(dir, "rev-parse", "HEAD");
  put(dir, "server/a.mjs", "uncommitted edit");
  const { runtime, env } = fakeInstall();
  const res = syncRuntimeDir(dir, { env });
  assert.equal(res.synced, true);
  assert.equal(read(runtime, "server/a.mjs"), "a1", "a dirty tracked file (--force, or edited after the guard) ships its committed blob");
  assert.equal(JSON.parse(read(runtime, "build-stamp.json")).commit, base);

  git(dir, "checkout", "-q", "--", "server/a.mjs");
  put(dir, "server/a.mjs", "a2");
  const next = commitAll(dir, "a2");
  const pinned = syncRuntimeDir(dir, { env, commit: base });
  assert.equal(pinned.synced, true);
  assert.equal(pinned.commit, base);
  assert.equal(read(runtime, "server/a.mjs"), "a1", "the guarded sha is synced even though HEAD is now a2");
  assert.equal(JSON.parse(read(runtime, "build-stamp.json")).commit, base, "the stamp names the commit the files came from");
  assert.equal(syncRuntimeDir(dir, { env }).commit, next);
  assert.equal(read(runtime, "server/a.mjs"), "a2");
});

test("idea-404: a source that is not a git repo (or an unknown sha) refuses with a clear reason and leaves the runtime alone", () => {
  const plain = tmp();
  put(plain, "server/a.mjs", "not tracked anywhere");
  const { runtime, env } = fakeInstall();
  put(runtime, "server/a.mjs", "live");
  writeFileSync(join(runtime, "build-stamp.json"), JSON.stringify({ commit: "old" }));
  const res = syncRuntimeDir(plain, { env });
  assert.equal(res.synced, false);
  assert.match(res.error, /^cannot read the git-tracked file list at HEAD \(.+\); only tracked files are synced, the live runtime was kept$/);
  const forced = runSync({ repoRoot: plain, env, force: true, build: okBuild, log: () => {} });
  assert.equal(forced.synced, false);
  assert.match(forced.refused, /cannot read the git-tracked file list .*build-stamp\.json not advanced/);
  assert.equal(read(runtime, "server/a.mjs"), "live");
  assert.equal(JSON.parse(read(runtime, "build-stamp.json")).commit, "old");
  const bad = syncRuntimeDir(trackedRepo(), { env, commit: "0123456789abcdef0123456789abcdef01234567" });
  assert.match(bad.error, /cannot read the git-tracked file list at 0123456/);
});

test("idea-404: files deleted from git (and earlier untracked leaks) are removed from mirrored dirs only; node_modules and installer extras stay", () => {
  const dir = trackedRepo();
  put(dir, "server/old.mjs", "old");
  put(dir, "server/Case.mjs", "case1");
  commitAll(dir, "old + Case");
  const { runtime, env } = fakeInstall();
  assert.equal(syncRuntimeDir(dir, { env }).synced, true);
  assert.equal(read(runtime, "server/old.mjs"), "old");

  git(dir, "rm", "-q", "server/old.mjs");
  git(dir, "mv", "server/Case.mjs", "server/tmp.mjs");
  git(dir, "mv", "server/tmp.mjs", "server/case.mjs");
  commitAll(dir, "delete old, rename Case -> case");
  put(runtime, "server/backend/leaked.mjs", "an untracked file an older sync copied");
  put(runtime, "runner/node_modules/pkg/index.js", "vendored");
  put(runtime, "node_modules/x/index.js", "vendored");
  put(runtime, "plugin/index.js", "installer");
  put(runtime, "scripts/squadz.mjs", "installer");
  put(runtime, "docs/profiles/DEFAULT_PACK.md", "installer");
  put(runtime, "dist/assets/old-chunk.js", "an older build's chunk");

  const res = syncRuntimeDir(dir, { env });
  assert.equal(res.synced, true, res.error);
  assert.deepEqual(res.pruned, ["server/backend/leaked.mjs", "server/old.mjs"], "a case-only rename never prunes its new spelling");
  assert.ok(!existsSync(join(runtime, "server/old.mjs")));
  assert.ok(!existsSync(join(runtime, "server/backend/leaked.mjs")));
  assert.ok(!existsSync(join(runtime, "server/backend")), "a dir emptied by the prune is removed");
  assert.ok(existsSync(join(runtime, "server")), "the mirrored dir itself stays");
  assert.ok(existsSync(join(runtime, "runner/node_modules/pkg")), "vendored dirs are never touched");
  assert.equal(read(runtime, "server/case.mjs"), "case1");
  for (const rel of ["runner/node_modules/pkg/index.js", "node_modules/x/index.js", "plugin/index.js", "scripts/squadz.mjs", "docs/profiles/DEFAULT_PACK.md", "dist/assets/old-chunk.js"]) {
    assert.ok(existsSync(join(runtime, rel)), `${rel} is not a git mirror and stays`);
  }
  const lines = [];
  put(runtime, "cli/stray.mjs", "stray");
  assert.equal(runSync({ repoRoot: dir, env, build: okBuild, log: (l) => lines.push(l) }).synced, true, lines.join("\n"));
  assert.match(lines.join("\n"), /removed 1 file\(s\) no longer tracked: cli\/stray\.mjs/);
});

test("idea-404: a failure while removing stale files rolls back the new files and the removed ones", () => {
  const dir = trackedRepo();
  const base = git(dir, "rev-parse", "HEAD");
  put(dir, "server/a.mjs", "a2");
  commitAll(dir, "a2");
  const { runtime, env } = fakeInstall();
  writeFileSync(join(runtime, "build-stamp.json"), JSON.stringify({ commit: base }));
  put(runtime, "server/a.mjs", "a-live");
  put(runtime, "server/gone1.mjs", "g1");
  put(runtime, "server/gone2.mjs", "g2");
  const rename = (a, b) => {
    if (a.replace(/\\/g, "/").endsWith("runtime/server/gone2.mjs")) throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
    renameSync(a, b);
  };
  const res = syncRuntimeDir(dir, { env, ops: { rename } });
  assert.equal(res.synced, false);
  assert.match(res.error, /EBUSY/);
  assert.equal(read(runtime, "server/a.mjs"), "a-live");
  assert.equal(read(runtime, "server/gone1.mjs"), "g1", "a removed stale file is put back");
  assert.equal(read(runtime, "server/gone2.mjs"), "g2");
  assert.ok(!existsSync(join(runtime, "cli/vs.mjs")), "newly placed files are taken out again");
  assert.equal(JSON.parse(read(runtime, "build-stamp.json")).commit, base);
});

test("idea-1406 (Hub4 #2): runSync --tip builds ONLY in a clean worktree under ~/.cache and never touches main checkout HEAD or dirty files", () => {
  const dir = trackedRepo();
  put(dir, "docs/note.md", "doc-v1");
  const oldHead = commitAll(dir, "add doc");
  // Create a newer commit on origin/master while main checkout stays behind AND dirty.
  git(dir, "checkout", "-qb", "ahead");
  put(dir, "server/a.mjs", "a-at-tip");
  put(dir, "src/app.ts", "export const v = 2;");
  const tipSha = commitAll(dir, "tip commit");
  git(dir, "update-ref", "refs/remotes/origin/master", tipSha);
  git(dir, "checkout", "-q", "master");
  assert.equal(git(dir, "rev-parse", "HEAD"), oldHead);

  // Leave dirty docs AND dirty server code in the shared main checkout.
  put(dir, "docs/note.md", "other-lane-dirty-doc");
  put(dir, "server/a.mjs", "other-lane-dirty-code");

  const { runtime, env } = fakeInstall();
  const cacheHome = tmp();
  const envWithCache = { ...env, XDG_CACHE_HOME: cacheHome };
  const lines = [];
  let builtDir = null;
  let builtAt = null;
  let ensured = null;
  const res = runSync({
    ensureDeps: ({ repoRoot, commit }) => {
      assert.equal(repoRoot, dir);
      assert.ok(existsSync(join(runtime, "sync.lock")));
      assert.equal(git(dir, "worktree", "list", "--porcelain").match(/^worktree /gm).length, 1);
      ensured = commit;
    },
    repoRoot: dir,
    env: envWithCache,
    tip: tipSha.slice(0, 8),
    build: (r) => {
      assert.equal(ensured, tipSha);
      builtDir = r;
      builtAt = git(r, "rev-parse", "HEAD");
      put(r, "dist/index.html", "built-tip");
      return { ok: true };
    },
    log: (l) => lines.push(l),
  });
  assert.equal(res.synced, true, lines.join("\n"));
  assert.equal(res.commit, tipSha);
  assert.ok(builtDir && builtDir.startsWith(join(cacheHome, "vibesquad-sync-worktrees")), `expected build under ~/.cache worktree, got ${builtDir}`);
  assert.notEqual(builtDir, dir, "never builds inside the shared main checkout");
  assert.equal(builtAt, tipSha, "build ran at the requested tip");
  assert.ok(!existsSync(builtDir), "temporary worktree under ~/.cache is cleaned up");
  // Shared main checkout was NEVER checked out, reset, or fast-forwarded, and all dirty files are untouched.
  assert.equal(git(dir, "rev-parse", "HEAD"), oldHead, "main checkout HEAD never moved");
  assert.equal(read(dir, "docs/note.md"), "other-lane-dirty-doc", "dirty docs in main checkout untouched");
  assert.equal(read(dir, "server/a.mjs"), "other-lane-dirty-code", "dirty code in main checkout untouched");
  // Live runtime received the requested tip's tracked files and built dist.
  assert.equal(read(runtime, "server/a.mjs"), "a-at-tip");
  assert.equal(read(runtime, "dist/index.html"), "built-tip");
  assert.equal(JSON.parse(read(runtime, "build-stamp.json")).commit, tipSha);
});

test("idea-1406 (Hub4 #3): folded requests build newest tip when earlier tips are ancestors, and refuse when an earlier tip is not an ancestor", () => {
  const dir = trackedRepo();
  const base = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-qb", "linear");
  put(dir, "server/a.mjs", "a-mid");
  const mid = commitAll(dir, "mid");
  put(dir, "server/a.mjs", "a-newest");
  const newest = commitAll(dir, "newest");
  git(dir, "update-ref", "refs/remotes/origin/master", newest);

  // A diverged branch off base (not an ancestor of newest).
  git(dir, "checkout", "-qb", "diverged", base);
  put(dir, "server/a.mjs", "a-diverged");
  const diverged = commitAll(dir, "diverged");
  git(dir, "checkout", "-q", "master");

  const { runtime, env } = fakeInstall();
  const envWithCache = { ...env, XDG_CACHE_HOME: tmp() };
  writeFileSync(join(runtime, "build-stamp.json"), JSON.stringify({ commit: base }));

  // 1) Diverged folded tip `diverged` has no common descendant with `newest` -> refuse loudly, runtime untouched.
  const refused = runSync({ repoRoot: dir, env: envWithCache, tip: newest, ancestors: [mid, diverged], build: okBuild, log: () => {} });
  assert.equal(refused.synced, false);
  assert.match(refused.refused ?? "", /folded tips diverge/);
  assert.equal(JSON.parse(read(runtime, "build-stamp.json")).commit, base, "old runtime stamp preserved on refusal");

  // 2) Folded tips [base, mid, newest] with newest last -> builds `newest` cleanly.
  const ok = runSync({ repoRoot: dir, env: envWithCache, tip: newest, ancestors: [base, mid], build: okBuild, log: () => {} });
  assert.equal(ok.synced, true, ok.refused);
  assert.equal(ok.commit, newest);
  assert.equal(read(runtime, "server/a.mjs"), "a-newest");
  assert.equal(JSON.parse(read(runtime, "build-stamp.json")).commit, newest);
  assert.equal(git(dir, "rev-parse", "HEAD"), base, "main checkout HEAD still untouched");

  // 3) M2: reverse order (descendant `newest` requested first, ancestor `mid` folded second -> tip=mid, ancestors=[newest]) -> still picks `newest`!
  const okReverse = runSync({ repoRoot: dir, env: envWithCache, tip: mid, ancestors: [newest, base], build: okBuild, log: () => {} });
  assert.equal(okReverse.synced, true, okReverse.refused);
  assert.equal(okReverse.commit, newest, "picks descendant tip regardless of request order");
  assert.equal(read(runtime, "server/a.mjs"), "a-newest");
  assert.equal(JSON.parse(read(runtime, "build-stamp.json")).commit, newest);
});

test("idea-1406: runSync with --tip refuses unknown tip and parseSyncArgv parses --tip and --require-ancestor", () => {
  const dir = trackedRepo();
  const { runtime, env } = fakeInstall();
  const unknown = runSync({ repoRoot: dir, env, tip: "deadbeef1234", build: okBuild, log: () => {} });
  assert.equal(unknown.synced, false);
  assert.match(unknown.refused ?? "", /not a known commit/);
  assert.ok(!existsSync(join(runtime, "build-stamp.json")));

  const parsed = parseSyncArgv(["--tip", "42c0e32d", "--require-ancestor", "1111111", "--require-ancestor=2222222"]);
  assert.equal(parsed.tip, "42c0e32d");
  assert.deepEqual(parsed.ancestors, ["1111111", "2222222"]);
  assert.equal(parseSyncArgv(["--tip=42c0e32d", "--dry-run"]).tip, "42c0e32d");
  assert.match(parseSyncArgv(["--tip"]).error ?? "", /--tip requires/);
  assert.match(parseSyncArgv(["--require-ancestor"]).error ?? "", /--require-ancestor requires/);
  assert.match(parseSyncArgv(["--bogus"]).error ?? "", /unknown flag/);
});

test("idea-1406 H1: removeTempWorktree detaches node_modules link before removal and skips remove on detach failure", () => {
  const dir = trackedRepo();
  const fakeModules = join(dir, "node_modules");
  mkdirSync(fakeModules, { recursive: true });
  const sentinel = join(fakeModules, "sentinel.txt");
  writeFileSync(sentinel, "keep-me");
  const head = git(dir, "rev-parse", "HEAD");

  // 1) Full runSync --tip links node_modules into the temp worktree; cleanup detaches it and preserves the target.
  const { env } = fakeInstall();
  const cacheHome = tmp();
  const envWithCache = { ...env, XDG_CACHE_HOME: cacheHome };
  let linkedInWt = false;
  let builtDir = null;
  const res = runSync({
    repoRoot: dir,
    env: envWithCache,
    tip: head,
    build: (r) => {
      builtDir = r;
      linkedInWt = lstatSync(join(r, "node_modules")).isSymbolicLink();
      put(r, "dist/index.html", "built");
      return { ok: true };
    },
    log: () => {},
  });
  assert.equal(res.synced, true, res.refused);
  assert.equal(linkedInWt, true, "temp worktree had a node_modules symlink/junction");
  assert.ok(!existsSync(builtDir), "temp worktree removed after detaching link");
  assert.ok(existsSync(sentinel), "main checkout node_modules sentinel still exists after cleanup");
  assert.equal(readFileSync(sentinel, "utf8"), "keep-me");

  // 2) If detaching fails, removeTempWorktree warns loudly and skips both git worktree remove and rmSync.
  const wt = join(tmp(), "wt-fail-detach");
  mkdirSync(wt, { recursive: true });
  symlinkSync(fakeModules, join(wt, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const warnings = [];
  let gitCalled = false;
  const removed = removeTempWorktree(dir, wt, () => { gitCalled = true; }, {
    log: (l) => warnings.push(l),
    detach: () => { throw Object.assign(new Error("link still attached"), { code: "ELINK" }); },
  });
  assert.equal(removed, false);
  assert.equal(gitCalled, false, "git worktree remove must be skipped when detach fails");
  assert.ok(existsSync(wt), "worktree dir must not be rmSync'd when detach fails");
  assert.ok(warnings.some((w) => /WARNING.*detach/i.test(w)), `expected loud warning, got: ${warnings.join(" | ")}`);
  assert.equal(readFileSync(sentinel, "utf8"), "keep-me");
  // Clean up our synthetic symlink before test.after runs rmSync on tmpDirs.
  rmSync(join(wt, "node_modules"), { force: true });
});

test("idea-1406 M1: runSync --tip refuses unmerged branch tips and accepts commits on master or origin/master", () => {
  const dir = trackedRepo();
  const base = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-qb", "feature/unmerged");
  put(dir, "server/a.mjs", "unmerged-code");
  const unmergedSha = commitAll(dir, "unmerged feature");
  git(dir, "checkout", "-q", "master");

  const { runtime, env } = fakeInstall();
  const envWithCache = { ...env, XDG_CACHE_HOME: tmp() };
  writeFileSync(join(runtime, "build-stamp.json"), JSON.stringify({ commit: base }));

  // 1) Unmerged branch name and unmerged sha are both refused.
  const refByName = runSync({ repoRoot: dir, env: envWithCache, tip: "feature/unmerged", build: okBuild, log: () => {} });
  assert.equal(refByName.synced, false);
  assert.match(refByName.refused ?? "", /not an ancestor of refs\/remotes\/origin\/master or refs\/heads\/master/);
  const refBySha = runSync({ repoRoot: dir, env: envWithCache, tip: unmergedSha, build: okBuild, log: () => {} });
  assert.equal(refBySha.synced, false);
  assert.match(refBySha.refused ?? "", /not an ancestor of refs\/remotes\/origin\/master or refs\/heads\/master/);
  assert.equal(JSON.parse(read(runtime, "build-stamp.json")).commit, base, "runtime untouched on refusal");

  // 2) Once merged to master (or reachable from refs/remotes/origin/master), the sha is accepted.
  git(dir, "merge", "--ff-only", "feature/unmerged");
  const okMaster = runSync({ repoRoot: dir, env: envWithCache, tip: unmergedSha, build: okBuild, log: () => {} });
  assert.equal(okMaster.synced, true, okMaster.refused);
  assert.equal(okMaster.commit, unmergedSha);
  assert.equal(read(runtime, "server/a.mjs"), "unmerged-code");

  // 3) Commit on refs/remotes/origin/master while local master lags is also accepted.
  git(dir, "checkout", "-qb", "ahead-remote");
  put(dir, "server/a.mjs", "origin-master-code");
  const originTip = commitAll(dir, "origin master tip");
  git(dir, "update-ref", "refs/remotes/origin/master", originTip);
  git(dir, "checkout", "-q", "master");
  const okOrigin = runSync({ repoRoot: dir, env: envWithCache, tip: originTip, build: okBuild, log: () => {} });
  assert.equal(okOrigin.synced, true, okOrigin.refused);
  assert.equal(okOrigin.commit, originTip);
  assert.equal(read(runtime, "server/a.mjs"), "origin-master-code");
});

test("idea-1406 L1: tip sync prunes stale tip-* worktrees after detaching links and runs git worktree prune", () => {
  const dir = trackedRepo();
  const fakeModules = join(dir, "node_modules");
  mkdirSync(fakeModules, { recursive: true });
  const sentinel = join(fakeModules, "sentinel.txt");
  writeFileSync(sentinel, "keep-me-l1");
  const head = git(dir, "rev-parse", "HEAD");

  const { env } = fakeInstall();
  const cacheHome = tmp();
  const cacheBase = join(cacheHome, "vibesquad-sync-worktrees");
  mkdirSync(cacheBase, { recursive: true });

  // Simulate a leaked worktree from a SIGKILLed previous sync, complete with a node_modules link.
  const staleWt = join(cacheBase, "tip-deadbee-99999-leaked");
  git(dir, "worktree", "add", "--detach", "--force", staleWt, head);
  symlinkSync(fakeModules, join(staleWt, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const unrelated = join(cacheBase, "keep-unrelated");
  mkdirSync(unrelated, { recursive: true });

  const res = runSync({
    repoRoot: dir,
    env: { ...env, XDG_CACHE_HOME: cacheHome },
    tip: head,
    build: okBuild,
    log: () => {},
  });
  assert.equal(res.synced, true, res.refused);
  assert.ok(!existsSync(staleWt), "stale tip-* worktree was pruned at start of tip sync");
  assert.ok(existsSync(sentinel), "linked node_modules target preserved when pruning stale worktree");
  assert.equal(readFileSync(sentinel, "utf8"), "keep-me-l1");
  assert.ok(existsSync(unrelated), "non-tip-* directory under cacheBase is untouched");
  const wtList = git(dir, "worktree", "list", "--porcelain");
  assert.ok(!wtList.includes("tip-deadbee-99999-leaked"), "git worktree metadata pruned");
});

test("idea-2608: dependency failure refuses HEAD and tip sync before a build or runtime update", () => {
  const dir = trackedRepo();
  const { env, runtime } = fakeInstall();
  const head = git(dir, "rev-parse", "HEAD");
  const calls = [];
  for (const tip of [null, head]) {
    const result = runSync({
      repoRoot: dir, env, tip, log: () => {},
      ensureDeps({ commit }) { calls.push(commit); throw new Error("npm offline"); },
      build: assert.fail,
    });
    assert.equal(result.synced, false);
    assert.match(result.refused, /dependency sync failed.*npm offline/);
    assert.equal(existsSync(join(runtime, "build-stamp.json")), false);
    assert.equal(existsSync(join(runtime, "sync.lock")), false);
  }
  assert.deepEqual(calls, [head, head]);
});

test("idea-2608: sync ships the tracked dependency helper", () => {
  const dir = trackedRepo();
  const helper = readFileSync(new URL("../server/deps-sync.mjs", import.meta.url), "utf8");
  put(dir, "server/deps-sync.mjs", helper);
  commitAll(dir, "add deps-sync");
  const { env, runtime } = fakeInstall();
  assert.equal(syncRuntimeDir(dir, { env }).synced, true);
  assert.equal(read(runtime, "server/deps-sync.mjs"), helper);
});

test("idea-1406 L2: compare tip lock to installed state even when main checkout lags", () => {
  const dir = trackedRepo();
  const lock = (version) => JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/pkg": { version } } });
  put(dir, "package-lock.json", lock("1"));
  commitAll(dir, "add lockfile v1");
  git(dir, "checkout", "-qb", "ahead-lock");
  put(dir, "package-lock.json", lock("2"));
  const tip = commitAll(dir, "bump lockfile v2");
  git(dir, "update-ref", "refs/remotes/origin/master", tip);
  git(dir, "checkout", "-q", "master");

  const { env } = fakeInstall();
  const logs = [];
  const sync = () => runSync({
    repoRoot: dir, env: { ...env, XDG_CACHE_HOME: tmp() }, tip,
    ensureDeps: () => {}, build: okBuild, log: (line) => logs.push(line),
  });
  put(dir, "node_modules/pkg/index.js", "");
  put(dir, "node_modules/.package-lock.json", lock("2"));
  const match = sync();
  assert.equal(match.synced, true, match.refused);
  assert.equal(match.warnings, undefined);
  assert.ok(!logs.some((line) => /package-lock\.json/.test(line)));

  put(dir, "node_modules/.package-lock.json", lock("1"));
  const mismatch = sync();
  assert.equal(mismatch.synced, true, mismatch.refused);
  assert.equal(mismatch.warnings.length, 1);
  assert.match(mismatch.warnings[0], /package-lock\.json .* differs from installed shared node_modules/);
  assert.ok(logs.some((line) => line.includes("WARNING: " + mismatch.warnings[0])));
});

test("M2: syncRuntimeDir refuses symlinked docs or docs/skills in runtimeDir before any write or prune", () => {
  const dir = trackedRepo();
  put(dir, "docs/skills/sample.md", "---\nname: sample\ntrigger: test\n---\nBody\n");
  commitAll(dir, "add builtin skill");

  for (const linkRel of ["docs/skills", "docs"]) {
    const { env, runtime } = fakeInstall();
    const outside = tmp();
    const outsideKeep = join(outside, "keep.md");
    writeFileSync(outsideKeep, "do-not-prune\n");

    const linkPath = join(runtime, linkRel);
    mkdirSync(join(linkPath, ".."), { recursive: true });
    symlinkSync(outside, linkPath, process.platform === "win32" ? "junction" : "dir");

    const res = syncRuntimeDir(dir, { env });
    assert.equal(res.synced, false);
    assert.match(res.error, /refusing symlink\/junction in runtime path/);
    assert.equal(existsSync(outsideKeep), true, `outside file must not be pruned via ${linkRel}`);
    assert.equal(readFileSync(outsideKeep, "utf8"), "do-not-prune\n");
    assert.equal(existsSync(join(outside, "sample.md")), false, `must not write sample.md via ${linkRel}`);
    assert.equal(existsSync(join(outside, "skills", "sample.md")), false, `must not write skills/sample.md via ${linkRel}`);
  }
});

test("M2: syncRuntimeDir refuses leaf symlinks inside docs/skills (tracked regular file or stale entry)", { skip: process.platform === "win32" }, () => {
  const dir = trackedRepo();
  put(dir, "docs/skills/sample.md", "---\nname: sample\ntrigger: test\n---\nBody\n");
  commitAll(dir, "add builtin skill");

  // 1) Leaf symlink replacing a tracked regular file.
  {
    const { env, runtime } = fakeInstall();
    const outside = tmp();
    const outsideTarget = join(outside, "secret.md");
    writeFileSync(outsideTarget, "original-secret\n");

    const linkPath = join(runtime, "docs/skills/sample.md");
    mkdirSync(join(linkPath, ".."), { recursive: true });
    symlinkSync(outsideTarget, linkPath);

    const res = syncRuntimeDir(dir, { env });
    assert.equal(res.synced, false);
    assert.match(res.error, /refusing symlink\/junction in runtime path/);
    assert.equal(readFileSync(outsideTarget, "utf8"), "original-secret\n");
  }

  // 2) Untracked (stale) leaf symlink inside docs/skills/.
  {
    const { env, runtime } = fakeInstall();
    const outside = tmp();
    const outsideTarget = join(outside, "keep.md");
    writeFileSync(outsideTarget, "do-not-prune\n");

    const linkPath = join(runtime, "docs/skills/stale-link.md");
    mkdirSync(join(linkPath, ".."), { recursive: true });
    symlinkSync(outsideTarget, linkPath);

    const res = syncRuntimeDir(dir, { env });
    assert.equal(res.synced, false);
    assert.match(res.error, /refusing symlink\/junction in runtime path/);
    assert.equal(existsSync(outsideTarget), true);
    assert.equal(readFileSync(outsideTarget, "utf8"), "do-not-prune\n");
  }
});

test("syncRuntimeDir syncs and re-syncs legitimate repo-tracked symlinks like runner/source-shim/cp", { skip: process.platform === "win32" }, () => {
  const dir = trackedRepo();
  put(dir, "runner/source-shim/source-write", "#!/bin/sh\necho shim\n");
  mkdirSync(join(dir, "runner/source-shim"), { recursive: true });
  symlinkSync("source-write", join(dir, "runner/source-shim/cp"));
  commitAll(dir, "add source-shim symlink");

  const { env, runtime } = fakeInstall();
  const first = syncRuntimeDir(dir, { env });
  assert.equal(first.synced, true, first.error);
  const destShim = join(runtime, "runner/source-shim/cp");
  assert.equal(lstatSync(destShim).isSymbolicLink(), true);
  assert.equal(readlinkSync(destShim), "source-write");

  // Re-syncing when the tracked symlink already exists in runtimeDir must succeed cleanly.
  const second = syncRuntimeDir(dir, { env });
  assert.equal(second.synced, true, second.error);
  assert.equal(lstatSync(destShim).isSymbolicLink(), true);
  assert.equal(readlinkSync(destShim), "source-write");

  // Updating the tracked symlink target in git replaces the live symlink cleanly.
  rmSync(join(dir, "runner/source-shim/cp"));
  symlinkSync("source-write-v2", join(dir, "runner/source-shim/cp"));
  commitAll(dir, "update source-shim symlink target");
  const third = syncRuntimeDir(dir, { env });
  assert.equal(third.synced, true, third.error);
  assert.equal(lstatSync(destShim).isSymbolicLink(), true);
  assert.equal(readlinkSync(destShim), "source-write-v2");
});

test("M1: syncRuntimeDir rejects git-tracked symlinks under docs/skills before publication", { skip: process.platform === "win32" }, () => {
  const dir = trackedRepo();
  put(dir, "docs/skills/good.md", "---\nname: good\ntrigger: test\n---\nBody\n");
  const base = commitAll(dir, "add valid builtin skill");

  const { env, runtime } = fakeInstall();
  const initial = syncRuntimeDir(dir, { env });
  assert.equal(initial.synced, true, initial.error);
  assert.equal(JSON.parse(read(runtime, "build-stamp.json")).commit, base);

  // Commit a tracked symlink under docs/skills/ alongside a legitimate server change.
  const outside = tmp();
  const secretPath = join(outside, "secret.md");
  writeFileSync(secretPath, "top-secret\n");
  symlinkSync(secretPath, join(dir, "docs/skills/evil.md"));
  put(dir, "server/a.mjs", "a2-should-not-publish");
  commitAll(dir, "add tracked symlink under docs/skills");

  const res = syncRuntimeDir(dir, { env });
  assert.equal(res.synced, false);
  assert.match(res.error, /refusing staged symlink in runtime path: docs\/skills\/evil\.md/);
  assert.throws(() => lstatSync(join(runtime, "docs/skills/evil.md")), { code: "ENOENT" }, "tracked skill symlink must not be installed");
  assert.equal(read(runtime, "server/a.mjs"), "a1", "rejection must happen before publishing other files");
  assert.equal(read(runtime, "docs/skills/good.md"), "---\nname: good\ntrigger: test\n---\nBody\n");
  assert.equal(JSON.parse(read(runtime, "build-stamp.json")).commit, base, "build-stamp.json must not advance on refusal");
});

// idea-3760: every scripts/ file resolved at run time by cli/, server/, runner/ (and transitive imports of tracked scripts/)
// must be covered by TRACKED_ENTRIES so the synced runtime never misses a file like scripts/remote/gui-wrapper.ps1.
function stripJsComments(src) {
  return src.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) =>
    m.startsWith("//") || m.startsWith("/*") ? " " : m,
  );
}

function walkRuntimeSourceFiles(repoRoot, dirs) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules") walk(p);
      } else if (/\.(?:mjs|js|ts|mts|cjs)$/.test(e.name)) {
        out.push(p);
      }
    }
  };
  for (const d of dirs) walk(join(repoRoot, d));
  return out;
}

function extractRuntimeScriptRefs(relFile, src) {
  const clean = stripJsComments(src);
  const refs = new Set();
  const relDir = posix.dirname(relFile);
  const addNormalized = (rawPath, { relativeToFile = false } = {}) => {
    const norm = relativeToFile
      ? posix.normalize(posix.join(relDir, rawPath))
      : posix.normalize(rawPath).replace(/^(?:\.\.\/)+/, "");
    if (norm.startsWith("scripts/") && norm.length > "scripts/".length && !norm.includes("*")) refs.add(norm);
  };

  // 1. new URL("...scripts/...", import.meta.url)
  for (const m of clean.matchAll(/\bnew\s+URL\(\s*(["'`])([^"'`\n]+)\1\s*,\s*import\.meta\.url\s*\)/g)) {
    addNormalized(m[2], { relativeToFile: true });
  }
  // 2. static import/export ... from "...scripts/..." and dynamic import("...scripts/...")
  for (const m of clean.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*)(["'`])([^"'`\n]+)\1/g)) {
    if (m[2].startsWith(".")) addNormalized(m[2], { relativeToFile: true });
  }
  // 3. path.join / path.resolve / join / resolve(..., "scripts", "a", "b") or (..., "../scripts/...")
  for (const m of clean.matchAll(/\b(?:path\.)?(?:join|resolve)\s*\(([^()]*)\)/g)) {
    const args = [];
    for (const part of m[1].split(",")) {
      const lit = /^\s*(["'`])([^"'`\n]+)\1\s*$/.exec(part);
      args.push(lit ? lit[2] : null);
    }
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (!a) continue;
      if (a === "scripts") {
        const tail = [];
        for (let j = i + 1; j < args.length && args[j] !== null; j++) tail.push(args[j]);
        if (tail.length) addNormalized(["scripts", ...tail].join("/"));
      } else if (/(?:^|\/)scripts\//.test(a)) {
        const idx = a.indexOf("scripts/");
        const tail = [a.slice(idx)];
        for (let j = i + 1; j < args.length && args[j] !== null; j++) tail.push(args[j]);
        addNormalized(tail.join("/"));
      }
    }
  }
  return [...refs];
}

const REPO_ONLY_SCRIPT_REFS = new Map([
  ["server/release.mjs -> scripts/sign-windows.mjs", "release script runs only from a repo checkout (Release Desk), never from the installed runtime"],
]);

const isCoveredByTrackedEntries = (relPath) =>
  TRACKED_ENTRIES.some((entry) => entry === relPath || relPath.startsWith(`${entry.replace(/\/+$/, "")}/`));

test("idea-3760: every scripts/ path resolved at run time by cli/, server/, runner/ is covered by TRACKED_ENTRIES", () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  assert.ok(TRACKED_ENTRIES.includes("scripts/remote/gui-wrapper.ps1"), "scripts/remote/gui-wrapper.ps1 must be in TRACKED_ENTRIES");
  assert.ok(trackedRuntimeFiles(repoRoot, "HEAD").includes("scripts/remote/gui-wrapper.ps1"), "trackedRuntimeFiles(HEAD) must include scripts/remote/gui-wrapper.ps1");

  const missing = [];
  const seenRefs = new Set();
  const seenExemptions = new Set();
  const visited = new Set();
  const queue = walkRuntimeSourceFiles(repoRoot, ["cli", "server", "runner"]);

  // Also follow relative imports from tracked scripts/ files so transitive scripts/ dependencies stay covered.
  for (const entry of TRACKED_ENTRIES) {
    if (entry.startsWith("scripts/") && /\.(?:mjs|js|ts|mts|cjs)$/.test(entry)) {
      const abs = join(repoRoot, entry);
      if (existsSync(abs)) queue.push(abs);
    }
  }

  while (queue.length) {
    const abs = queue.shift();
    if (visited.has(abs)) continue;
    visited.add(abs);
    const relFile = relative(repoRoot, abs).replace(/\\/g, "/");
    const refs = extractRuntimeScriptRefs(relFile, readFileSync(abs, "utf8"));
    for (const ref of refs) {
      const key = `${relFile} -> ${ref}`;
      if (REPO_ONLY_SCRIPT_REFS.has(key)) {
        seenExemptions.add(key);
        continue;
      }
      seenRefs.add(key);
      assert.ok(existsSync(join(repoRoot, ref)), `referenced runtime script does not exist in repo: ${key}`);
      if (!isCoveredByTrackedEntries(ref)) {
        missing.push(key);
      } else if (/\.(?:mjs|js|ts|mts|cjs)$/.test(ref)) {
        queue.push(join(repoRoot, ref));
      }
    }
  }

  assert.deepEqual(missing, [], `runtime code resolves scripts/ paths missing from TRACKED_ENTRIES: ${missing.join(", ")}`);
  // Non-vacuous check: scanner must catch all three real forms (new URL, path.resolve, static import).
  for (const expected of [
    "cli/remote-gui.mjs -> scripts/remote/gui-wrapper.ps1",
    "cli/vs.mjs -> scripts/restart-runtime.mjs",
    "server/usage-export-worker.mjs -> scripts/audit-trust.mjs",
  ]) {
    assert.ok(seenRefs.has(expected), `expected scanner to find ${expected}`);
  }
  for (const key of REPO_ONLY_SCRIPT_REFS.keys()) {
    assert.ok(seenExemptions.has(key), `stale exemption in REPO_ONLY_SCRIPT_REFS (no longer referenced): ${key}`);
  }
});

test("idea-1420 L-a: pruneStaleTipWorktrees skips live owner pid, prunes dead/reused pid and no-pid folders", () => {
  const dir = trackedRepo();
  const head = git(dir, "rev-parse", "HEAD");
  const cacheHome = tmp();
  const cacheBase = join(cacheHome, "vibesquad-sync-worktrees");
  mkdirSync(cacheBase, { recursive: true });

  // 1. Folder owned by our live process (process.pid started before folder creation) -> MUST be kept.
  const liveName = `tip-${head.slice(0, 7)}-${process.pid}-a1b2c3d4`;
  const liveWt = join(cacheBase, liveName);
  git(dir, "worktree", "add", "--detach", "--force", liveWt, head);

  // 2. Folder owned by a dead pid -> MUST be pruned.
  const deadName = `tip-${head.slice(0, 7)}-999999-deadbeef`;
  const deadWt = join(cacheBase, deadName);
  git(dir, "worktree", "add", "--detach", "--force", deadWt, head);

  // 3. Folder with a live pid (process.pid) whose mtime is OLDER than the process start time (PID reuse!) -> MUST be pruned.
  const reusedName = `tip-${head.slice(0, 7)}-${process.pid}-11223344`;
  const reusedWt = join(cacheBase, reusedName);
  git(dir, "worktree", "add", "--detach", "--force", reusedWt, head);
  const longAgo = new Date(Date.now() - 3600_000);
  utimesSync(reusedWt, longAgo, longAgo);

  // 4. Folder without a readable pid (e.g. tip-nopid, tip-abc-0-zero) -> handled safely (no kill(0)) and pruned when unused.
  const noPidName = "tip-nopid";
  const noPidWt = join(cacheBase, noPidName);
  git(dir, "worktree", "add", "--detach", "--force", noPidWt, head);

  const logs = [];
  const removed = pruneStaleTipWorktrees(dir, cacheBase, undefined, { log: (l) => logs.push(l) });

  assert.ok(existsSync(liveWt), "live owner pid tip-* worktree must NOT be deleted");
  assert.ok(!removed.includes(liveName), "live owner pid tip-* must not be in removed list");
  assert.ok(logs.some((l) => l.includes(liveName) && l.includes("alive")), "should log why live tip-* was kept");

  assert.ok(!existsSync(deadWt), "dead pid tip-* worktree must be pruned");
  assert.ok(removed.includes(deadName));

  assert.ok(!existsSync(reusedWt), "PID-reused tip-* worktree (mtime older than process start) must be pruned");
  assert.ok(removed.includes(reusedName));

  assert.ok(!existsSync(noPidWt), "folder without readable pid must be pruned safely");
  assert.ok(removed.includes(noPidName));

  // Cleanup the live worktree we created for the test.
  removeTempWorktree(dir, liveWt, undefined, { log: () => {} });
});

test("idea-1420/3150: removeTempWorktree and pruneStaleTipWorktrees prune only their own metadata, preserving unrelated moved worktrees", () => {
  const dir = trackedRepo();
  const head = git(dir, "rev-parse", "HEAD");
  const cacheHome = tmp();
  const cacheBase = join(cacheHome, "vibesquad-sync-worktrees");
  mkdirSync(cacheBase, { recursive: true });

  // Unrelated moved worktree (folder relocated before git worktree repair).
  const otherWt = join(tmp(), "other-lane-wt");
  const movedWt = join(tmp(), "other-lane-moved");
  git(dir, "worktree", "add", "-b", "other-3150", otherWt, head);
  writeFileSync(join(otherWt, "wip.txt"), "staged");
  git(otherWt, "add", "wip.txt");
  renameSync(otherWt, movedWt);
  const otherAdmin = join(dir, ".git", "worktrees", "other-lane-wt");
  assert.ok(existsSync(otherAdmin));

  // Leaked tip-* worktree whose folder was already deleted manually (so `git worktree remove` fails and metadata pruning is needed).
  const deadName = `tip-${head.slice(0, 7)}-999999-leaked3150`;
  const deadWt = join(cacheBase, deadName);
  git(dir, "worktree", "add", "--detach", "--force", deadWt, head);
  rmSync(deadWt, { recursive: true, force: true });
  const deadAdmin = join(dir, ".git", "worktrees", deadName);
  assert.ok(existsSync(deadAdmin), "sanity: dead worktree metadata exists before removeTempWorktree");

  assert.equal(removeTempWorktree(dir, deadWt, undefined, { log: () => {} }), true);
  assert.ok(!existsSync(deadAdmin), "own worktree metadata entry must be pruned");
  assert.ok(existsSync(otherAdmin), "unrelated moved worktree metadata must NOT be pruned");

  // pruneStaleTipWorktrees must also leave other-lane-wt untouched.
  pruneStaleTipWorktrees(dir, cacheBase, undefined, { log: () => {} });
  assert.ok(existsSync(otherAdmin), "pruneStaleTipWorktrees must NOT prune unrelated moved worktree metadata");

  git(dir, "worktree", "repair", movedWt);
  assert.match(git(movedWt, "status", "--short"), /A\s+wip\.txt/);
});
