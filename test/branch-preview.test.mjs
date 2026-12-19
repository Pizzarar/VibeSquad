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

// ---- TS7: pinned preview, badge, hits ----
import { addHit, checkRepro, listHits, verifyHit } from "../server/preview-hits.mjs";
import { previewStatus } from "../server/branch-preview.mjs";

const commit = (repo, msg, file) => {
  if (file) writeFileSync(join(repo, file[0]), file[1]);
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", msg);
  return git(repo, "rev-parse", "HEAD");
};

test("pin does not advance without refresh; refresh advances and badge numbers are right; sweep guard present", async (t) => {
  const f = fixture(t);
  const o = { project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home, build: fakeBuild, registerOpts: f.opts };
  const pinned = git(f.repo, "rev-parse", "feat/x");
  const p = await startPreview(o);
  t.after(() => stopPreview(o));
  assert.equal(p.pinnedSha, pinned);
  assert.equal(p.behind, 0);
  assert.ok(existsSync(join(p.scratch, ".vs-keep")));
  // branch moves 2 commits ahead
  git(f.repo, "checkout", "-q", "feat/x");
  commit(f.repo, "two"); const tip = commit(f.repo, "three");
  const again = await startPreview(o);
  assert.equal(again.reused, true);
  assert.equal(again.pinnedSha, pinned);
  assert.equal(again.port, p.port);
  const live = await (await fetch(p.url + "__preview.json")).json();
  assert.deepEqual({ pinnedSha: live.pinnedSha, tipSha: live.tipSha, behind: live.behind, resolved: live.resolved }, { pinnedSha: pinned, tipSha: tip, behind: 2, resolved: 0 });
  assert.equal(previewStatus({ project: "demo", ref: "feat/x", home: f.home }).behind, 2);
  assert.equal(listVersions("demo", f.opts).length, 1);
  // a hit resolved on the newer commit counts
  const hit = await addHit({ project: "demo", ref: "feat/x", sha: pinned, text: "x broken", repro: ["node", "ok.mjs"], home: f.home });
  assert.equal(hit.sha, pinned);
  const ok = join(f.repo, "ok.mjs"); writeFileSync(ok, "process.exit(0)");
  commit(f.repo, "four", ["ok.mjs", "process.exit(0)"]);
  const v = await verifyHit({ project: "demo", id: hit.id, repoRoot: f.repo, root: f.root, home: f.home });
  assert.equal(v.status, "resolved");
  assert.equal((await (await fetch(p.url + "__preview.json")).json()).resolved, 1);
  // explicit refresh advances the pin
  const newTip = git(f.repo, "rev-parse", "feat/x");
  const r = await startPreview({ ...o, refresh: true });
  assert.equal(r.pinnedSha, newTip);
  assert.equal(r.behind, 0);
  assert.equal(r.resolved, 0);
  assert.notEqual(r.versionId, p.versionId);
  assert.equal(getVersion("demo", r.versionId, f.opts).commit, newTip);
  assert.equal(listVersions("demo", f.opts).length, 2);
});

test("hit tagged with sha; repro pass on HEAD auto-closes, fail keeps open", async (t) => {
  const f = fixture(t);
  commit(f.repo, "base", ["pass.mjs", "process.exit(0)"]);
  writeFileSync(join(f.repo, "fail.mjs"), "process.exit(3)");
  const head = commit(f.repo, "head", ["fail.mjs", "process.exit(3)"]);
  const mk = (repro) => addHit({ project: "demo", ref: "master", sha: head, text: "bug", repro, home: f.home });
  const a = await mk(["node", "pass.mjs"]), b = await mk(["node", "fail.mjs"]), c = await mk(null);
  assert.equal(a.sha, head);
  const o = { project: "demo", repoRoot: f.repo, root: f.root, home: f.home };
  assert.equal((await verifyHit({ ...o, id: a.id })).status, "resolved");
  const vb = await verifyHit({ ...o, id: b.id });
  assert.equal(vb.status, "open");
  assert.equal(vb.lastVerify.code, 3);
  await assert.rejects(verifyHit({ ...o, id: c.id }), { code: "NO_REPRO" });
  assert.equal(listHits("demo", { status: "open", home: f.home }).length, 2);
  assert.equal(listHits("demo", { status: "resolved", home: f.home })[0].resolvedSha, head);
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1);
});

test("unsafe repro refused", async (t) => {
  const f = fixture(t);
  for (const r of ["rm -rf /", ["sh", "-c", "id"], ["bash"], ["node", "/etc/passwd"], ["node", "../x.js"], ["node", "-e", "1"], ["git", "push"], [], ["node", 5], ["node", "a\0b"], ["npm", "~/x"]]) {
    assert.throws(() => checkRepro(r), { code: "UNSAFE_REPRO" }, JSON.stringify(r));
    await assert.rejects(addHit({ project: "demo", ref: "master", sha: "abcdef0", text: "t", repro: r, home: f.home }), { code: "UNSAFE_REPRO" });
  }
  assert.deepEqual(checkRepro(["node", "test/a.mjs", "--flag"]), ["node", "test/a.mjs", "--flag"]);
  assert.equal(listHits("demo", { home: f.home }).length, 0);
});
