import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { checkRef, listPreviews, startPreview, stopPreview } from "../server/branch-preview.mjs";
import { getVersion, listVersions } from "../server/playable-versions.mjs";

const tmp = process.env.VS_TEST_TMPDIR || join(process.env.HOME, ".cache", "vs-test-tmp", "ts2");
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
const listening = (port) => new Promise((ok) => { const c = connect({ port, host: "127.0.0.1" }); c.once("connect", () => { c.destroy(); ok(true); }); c.once("error", () => ok(false)); });
const fakeBuild = async (cwd) => { mkdirSync(join(cwd, "dist"), { recursive: true }); writeFileSync(join(cwd, "dist", "index.html"), "<h1>preview</h1>"); };

function fixture(t) {
  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "bp-"));
  const repo = join(base, "repo"), root = join(base, "scratch"), home = join(base, "home");
  mkdirSync(repo); mkdirSync(root); mkdirSync(home);
  git(repo, "init", "-q", "-b", "master");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "one");
  git(repo, "branch", "feat/x");
  const live = join(base, "runtime"); mkdirSync(live); writeFileSync(join(live, "build-stamp.json"), "{}");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, repo, root, home, live, opts: { homeDir: home } };
}

test("preview serves on its own port, registers the sha, leaves live dirs alone, stop frees port + scratch", async (t) => {
  const f = fixture(t);
  const before = readdirSync(f.live).join();
  const sha = git(f.repo, "rev-parse", "feat/x");
  const p = await startPreview({ project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home, build: fakeBuild, registerOpts: f.opts });
  t.after(() => stopPreview({ project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home }));
  assert.equal(p.sha, sha);
  assert.notEqual(p.port, 4180);
  assert.match(p.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(await (await fetch(p.url)).text(), "<h1>preview</h1>");
  assert.equal((await fetch(p.url, { method: "POST" })).status, 405);
  assert.equal((await fetch(p.url + "..%2f..%2fetc/passwd")).status, 200); // falls back to index.html, never the file
  assert.equal(await (await fetch(p.url + "..%2f..%2fetc/passwd")).text(), "<h1>preview</h1>");
  const v = getVersion("demo", p.versionId, f.opts);
  assert.equal(v.commit, sha);
  assert.equal(v.branch, "feat/x");
  assert.equal(listVersions("demo", f.opts).length, 1);
  assert.equal(readdirSync(f.live).join(), before);
  assert.ok(p.scratch.startsWith(join(f.root, "demo") + "/"));
  assert.equal(listPreviews("demo", { home: f.home })[0].running, true);
  const again = await startPreview({ project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home, build: fakeBuild, registerOpts: f.opts });
  assert.equal(again.reused, true);
  assert.equal(again.port, p.port);

  const r = await stopPreview({ project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home });
  assert.equal(r.stopped, true);
  for (let i = 0; i < 30 && (await listening(p.port)); i++) await new Promise((r2) => setTimeout(r2, 100));
  assert.equal(await listening(p.port), false);
  assert.equal(existsSync(p.scratch), false);
  assert.equal(listPreviews("demo", { home: f.home }).length, 0);
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1);
});

test("bad refs are refused before git or scratch is touched", async (t) => {
  const f = fixture(t);
  for (const ref of ["--upload-pack=x", "../etc", "a/../b", "", "x y", "a;b", "refs/heads/", "-f"]) {
    assert.throws(() => checkRef(ref), { code: "BAD_REF" }, ref);
  }
  await assert.rejects(startPreview({ project: "demo", ref: "no-such-branch", repoRoot: f.repo, root: f.root, home: f.home, build: fakeBuild, registerOpts: f.opts }), { code: "BAD_REF" });
  assert.deepEqual(readdirSync(f.root), []);
  assert.equal(listVersions("demo", f.opts).length, 0);
});

test("failed build cleans the scratch worktree and registers nothing", async (t) => {
  const f = fixture(t);
  await assert.rejects(startPreview({ project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home, build: async () => { throw new Error("boom"); }, registerOpts: f.opts }), /boom/);
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1);
  assert.equal(listVersions("demo", f.opts).length, 0);
});
