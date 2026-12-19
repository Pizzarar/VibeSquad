import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { listPreviews, previewStatus, startPreview, stopPreview } from "../server/branch-preview.mjs";
import { HitError, addHit, checkRepro, listHits, verifyHit, verifyOpenHits } from "../server/preview-hits.mjs";
import { SCRATCH_KEEP_MARKER } from "../server/managed-scratch.mjs";

const tmp = process.env.VS_TEST_TMPDIR || join(process.env.HOME, ".cache", "vs-test-tmp", "ts7");
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }).trim();
const fakeBuild = async (cwd) => { mkdirSync(join(cwd, "dist"), { recursive: true }); writeFileSync(join(cwd, "dist", "index.html"), "<h1>p</h1>"); };
const commit = (repo, file, body, msg) => { writeFileSync(join(repo, file), body); git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", msg); return git(repo, "rev-parse", "HEAD"); };

function fixture(t) {
  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "pin-"));
  const repo = join(base, "repo"), root = join(base, "scratch"), home = join(base, "home");
  for (const d of [repo, root, home]) mkdirSync(d);
  git(repo, "init", "-q", "-b", "master");
  writeFileSync(join(repo, "check.mjs"), "import {existsSync} from 'node:fs'; process.exit(existsSync('fixed.txt') ? 0 : 1);\n");
  commit(repo, "a.txt", "1", "one");
  git(repo, "checkout", "-q", "-b", "feat/x");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { repo, root, home, opts: { homeDir: home }, base };
}
const start = (f, extra = {}) => startPreview({ project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home, build: fakeBuild, registerOpts: f.opts, ...extra });
const stop = (f) => stopPreview({ project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home });

test("pin does not advance without refresh; refresh advances; badge numbers are right", async (t) => {
  const f = fixture(t);
  const pin = git(f.repo, "rev-parse", "HEAD");
  const p = await start(f);
  t.after(() => stop(f));
  assert.equal(p.pinnedSha, pin);
  commit(f.repo, "b.txt", "2", "two"); commit(f.repo, "c.txt", "3", "three");
  const tip = git(f.repo, "rev-parse", "HEAD");
  const again = await start(f);
  assert.equal(again.reused, true);
  assert.equal(again.pinnedSha, pin);
  assert.equal(again.behind, 2);
  const st = previewStatus({ project: "demo", ref: "feat/x", home: f.home });
  assert.deepEqual([st.pinnedSha, st.tipSha, st.behind, st.resolved], [pin, tip, 2, 0]);
  const badge = await (await fetch(p.url + "__preview.json")).json();
  assert.deepEqual([badge.pinnedSha, badge.tipSha, badge.behind, badge.resolved], [pin, tip, 2, 0]);
  assert.equal(listPreviews("demo", { home: f.home }).length, 1); // .serve.json is not a second preview
  const r = await start(f, { refresh: true });
  assert.equal(r.pinnedSha, tip);
  assert.equal(r.behind, 0);
  assert.notEqual(r.versionId, p.versionId);
  assert.equal(existsSync(join(r.scratch, SCRATCH_KEEP_MARKER)), true); // sweep guard (managed-scratch honours .vs-keep: "pinned")
  const badge2 = await (await fetch(r.url + "__preview.json")).json();
  assert.equal(badge2.behind, 0);
});

test("hit is tagged with the preview sha; passing repro on HEAD auto-closes, failing keeps open; badge resolved counts", async (t) => {
  const f = fixture(t);
  const pin = git(f.repo, "rev-parse", "HEAD");
  const p = await start(f);
  t.after(() => stop(f));
  const h1 = await addHit({ project: "demo", ref: "feat/x", sha: p.pinnedSha, text: "needs fix", repro: ["node", "check.mjs"], home: f.home });
  const h2 = await addHit({ project: "demo", ref: "feat/x", sha: p.pinnedSha, text: "never fixed", repro: ["node", "nope.mjs"], home: f.home });
  assert.equal(h1.sha, pin);
  assert.equal(h1.status, "open");
  const vopts = { project: "demo", repoRoot: f.repo, root: f.root, home: f.home };
  const still = await verifyHit({ ...vopts, id: h1.id }); // HEAD still unfixed
  assert.equal(still.status, "open");
  commit(f.repo, "fixed.txt", "ok", "fix");
  const out = await verifyOpenHits({ ...vopts, ref: "feat/x" });
  assert.equal(out.find((h) => h.id === h1.id).status, "resolved");
  assert.equal(out.find((h) => h.id === h2.id).status, "open");
  assert.equal(listHits("demo", { ref: "feat/x", status: "open", home: f.home }).length, 1);
  assert.equal(previewStatus({ project: "demo", ref: "feat/x", home: f.home }).resolved, 1);
  assert.deepEqual(readdirSync(join(f.root, "demo")).filter((d) => d.startsWith("verify-")), []); // verify scratch cleaned up
  const r = await start(f, { refresh: true }); // pin moves past the fix: nothing is "resolved since the pin" any more
  assert.equal(r.resolved, 0);
});

test("timeout keeps the hit open", async (t) => {
  const f = fixture(t);
  const p = await start(f);
  t.after(() => stop(f));
  const h = await addHit({ project: "demo", ref: "feat/x", sha: p.pinnedSha, text: "slow", repro: ["node", "check.mjs"], home: f.home });
  const v = await verifyHit({ project: "demo", repoRoot: f.repo, root: f.root, home: f.home, id: h.id, run: async () => ({ code: null, timedOut: true }) });
  assert.equal(v.status, "open");
  assert.equal(v.lastVerify.timedOut, true);
});

test("unsafe repro is refused", async (t) => {
  const f = fixture(t);
  for (const bad of ["node check.mjs", ["sh", "-c", "x"], ["node", "../x.mjs"], ["node", "/etc/passwd"], ["node", "~/x"], ["node", "-e", "1"], ["git", "push"], [], ["node", ""], ["node", "a\0b"], ["node", "--require=/tmp/x"]]) {
    assert.throws(() => checkRepro(bad), { code: "UNSAFE_REPRO" }, JSON.stringify(bad));
    await assert.rejects(addHit({ project: "demo", ref: "feat/x", sha: "abc1234", text: "t", repro: bad, home: f.home }), HitError);
  }
  assert.equal(listHits("demo", { home: f.home }).length, 0);
  assert.deepEqual(checkRepro(["node", "check.mjs"]), ["node", "check.mjs"]);
});
