import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { isOurPreview, listPreviews, previewSlug, previewStatus, startPreview, stopPreview } from "../server/branch-preview.mjs";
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
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) { try { await fn(); } catch {} }
    for (const p of listPreviews("demo", { home })) {
      try { await stopPreview({ project: "demo", ref: p.ref, repoRoot: repo, root, home }); } catch {
        if (isOurPreview(p)) { try { process.kill(p.pid, "SIGTERM"); } catch {} }
      }
    }
    rmSync(base, { recursive: true, force: true });
  });
  return { repo, root, home, opts: { homeDir: home }, base, cleanup: (fn) => cleanups.push(fn) };
}
const start = (f, extra = {}) => startPreview({ project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home, build: fakeBuild, registerOpts: f.opts, ...extra });
const stop = (f) => stopPreview({ project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home });

test("pin does not advance without refresh; refresh advances; badge numbers are right", async (t) => {
  const f = fixture(t);
  const pin = git(f.repo, "rev-parse", "HEAD");
  const p = await start(f);
  f.cleanup(() => stop(f));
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
  f.cleanup(() => stop(f));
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
  f.cleanup(() => stop(f));
  const h = await addHit({ project: "demo", ref: "feat/x", sha: p.pinnedSha, text: "slow", repro: ["node", "check.mjs"], home: f.home });
  const v = await verifyHit({ project: "demo", repoRoot: f.repo, root: f.root, home: f.home, id: h.id, run: async () => ({ code: null, timedOut: true }) });
  assert.equal(v.status, "open");
  assert.equal(v.lastVerify.timedOut, true);
});

test("unsafe repro is refused", async (t) => {
  const f = fixture(t);
  for (const bad of ["node check.mjs", ["sh", "-c", "x"], ["node", "../x.mjs"], ["node", "/etc/passwd"], ["node", "~/x"], ["node", "-e", "1"], ["git", "push"], [], ["node", ""], ["node", "a\0b"], ["node", "--require=/tmp/x"], ["npx", "x"], ["python3", "x.py"], ["git", "status"], ["node", "--import", "x.mjs"], ["node", "-r", "x"], ["node", "--loader=x"], ["npm", "--prefix", "/x", "test"], ["npm", "test", "--userconfig=x"], ["npm", "run", "-x"], ["npm", "-C", "x", "test"]]) {
    assert.throws(() => checkRepro(bad), { code: "UNSAFE_REPRO" }, JSON.stringify(bad));
    await assert.rejects(addHit({ project: "demo", ref: "feat/x", sha: "abc1234", text: "t", repro: bad, home: f.home }), HitError);
  }
  assert.equal(listHits("demo", { home: f.home }).length, 0);
  assert.deepEqual(checkRepro(["node", "check.mjs"]), ["node", "check.mjs"]);
});

test("repro timeout kills the whole process group (real child + grandchild, not injected)", async (t) => {
  const f = fixture(t);
  const p = await start(f);
  f.cleanup(() => stop(f));
  const marker = join(f.base, "grandchild.pid");
  writeFileSync(join(f.repo, "slow.mjs"), `import {spawn} from 'node:child_process'; import {writeFileSync} from 'node:fs';
const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {stdio:'ignore'}); writeFileSync(${JSON.stringify(marker)}, String(g.pid)); setInterval(()=>{},1000);`);
  git(f.repo, "add", "-A"); git(f.repo, "commit", "-q", "-m", "slow");
  const h = await addHit({ project: "demo", ref: "feat/x", sha: p.pinnedSha, text: "slow", repro: ["node", "slow.mjs"], home: f.home });
  const v = await verifyHit({ project: "demo", repoRoot: f.repo, root: f.root, home: f.home, id: h.id, timeoutMs: 1500 });
  assert.equal(v.status, "open");
  assert.equal(v.lastVerify.timedOut, true);
  const gpid = Number(readFileSync(marker, "utf8"));
  await new Promise((r) => setTimeout(r, 200));
  assert.throws(() => process.kill(gpid, 0), { code: "ESRCH" }, "grandchild must be dead");
});

test("repro env is scrubbed (no tokens, HOME/TMPDIR inside scratch)", async (t) => {
  const f = fixture(t);
  const p = await start(f);
  f.cleanup(() => stop(f));
  const out = join(f.base, "env.json");
  writeFileSync(join(f.repo, "env.mjs"), `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(out)}, JSON.stringify({e: process.env, cwd: process.cwd()}));`);
  git(f.repo, "add", "-A"); git(f.repo, "commit", "-q", "-m", "env");
  process.env.VIBESQUAD_SECRET = "s3"; process.env.ANTHROPIC_API_KEY = "k";
  t.after(() => { delete process.env.VIBESQUAD_SECRET; delete process.env.ANTHROPIC_API_KEY; });
  const h = await addHit({ project: "demo", ref: "feat/x", sha: p.pinnedSha, text: "e", repro: ["node", "env.mjs"], home: f.home });
  await verifyHit({ project: "demo", repoRoot: f.repo, root: f.root, home: f.home, id: h.id });
  const { e, cwd } = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(e.VIBESQUAD_SECRET, undefined); assert.equal(e.ANTHROPIC_API_KEY, undefined);
  assert.ok(e.HOME.startsWith(cwd), `HOME ${e.HOME} inside ${cwd}`); assert.ok(e.TMPDIR.startsWith(cwd));
});

test("node script that symlinks outside the worktree is refused", async (t) => {
  const f = fixture(t);
  const p = await start(f);
  f.cleanup(() => stop(f));
  writeFileSync(join(f.base, "outside.mjs"), "process.exit(0)");
  symlinkSync(join(f.base, "outside.mjs"), join(f.repo, "link.mjs"));
  git(f.repo, "add", "-A"); git(f.repo, "commit", "-q", "-m", "link");
  const h = await addHit({ project: "demo", ref: "feat/x", sha: p.pinnedSha, text: "l", repro: ["node", "link.mjs"], home: f.home });
  await assert.rejects(verifyHit({ project: "demo", repoRoot: f.repo, root: f.root, home: f.home, id: h.id }), { code: "UNSAFE_REPRO" });
  assert.equal(listHits("demo", { status: "open", home: f.home }).length, 1);
});

test("hit with a bad ref is refused", async (t) => {
  const f = fixture(t);
  await assert.rejects(addHit({ project: "demo", ref: "--x", sha: "abc1234", text: "t", home: f.home }), { code: "BAD_REF" });
});

test("pin persists across stop; ordinary start serves the SAME sha; only refresh advances", async (t) => {
  const f = fixture(t);
  const pin = git(f.repo, "rev-parse", "HEAD");
  const p = await start(f);
  commit(f.repo, "b.txt", "2", "two");
  const tip = git(f.repo, "rev-parse", "HEAD");
  await stop(f);
  assert.equal(previewStatus({ project: "demo", ref: "feat/x", home: f.home, repoRoot: f.repo }).pinnedSha, pin);
  assert.equal(previewStatus({ project: "demo", ref: "feat/x", home: f.home, repoRoot: f.repo }).running, false);
  const again = await start(f);
  f.cleanup(() => stop(f));
  assert.equal(again.pinnedSha, pin);
  assert.equal(again.versionId, p.versionId);
  assert.equal(git(again.scratch, "rev-parse", "HEAD"), pin);
  const r = await start(f, { refresh: true });
  assert.equal(r.pinnedSha, tip);
});

test("failed refresh leaves no record pointing at removed scratch; old pin kept", async (t) => {
  const f = fixture(t);
  const pin = git(f.repo, "rev-parse", "HEAD");
  await start(f);
  commit(f.repo, "b.txt", "2", "two");
  await assert.rejects(start(f, { refresh: true, build: async () => { throw new Error("boom"); } }), /boom/);
  assert.equal(listPreviews("demo", { home: f.home }).length, 0);
  const st = previewStatus({ project: "demo", ref: "feat/x", home: f.home, repoRoot: f.repo });
  assert.equal(st.pinnedSha, pin);
  assert.equal(st.running, false);
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1);
  const ok = await start(f);
  f.cleanup(() => stop(f));
  assert.equal(ok.pinnedSha, pin);
});

test("slug is collision-free for distinct refs", () => {
  assert.notEqual(previewSlug("feat/x"), previewSlug("feat-x"));
  assert.notEqual(previewSlug("a/b"), previewSlug("a_b"));
});

test("stop refuses to signal a pid that is not our preview server", async (t) => {
  const f = fixture(t);
  const p = await start(f);
  const { spawn } = await import("node:child_process");
  const other = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  const file = join(f.home, "branch-previews", "demo", previewSlug("feat/x") + ".json");
  const rec = JSON.parse(readFileSync(file, "utf8"));
  f.cleanup(async () => {
    if (other.exitCode === null && other.signalCode === null) { try { other.kill("SIGKILL"); } catch {} }
    await stop(f);
    if (isOurPreview(rec)) { try { process.kill(rec.pid, "SIGTERM"); } catch {} }
  });
  writeFileSync(file, JSON.stringify({ ...rec, pid: other.pid }));
  await stop(f);
  assert.doesNotThrow(() => process.kill(other.pid, 0), "unrelated pid must survive stop");
  if (isOurPreview(rec)) { try { process.kill(rec.pid, "SIGTERM"); } catch {} }
});

test("static server: symlink in dist pointing outside is refused; dist file is served", async (t) => {
  const f = fixture(t);
  const dist = join(f.base, "dist"); mkdirSync(dist);
  writeFileSync(join(dist, "index.html"), "<h1>ok</h1>");
  writeFileSync(join(f.base, "secret.txt"), "SECRET");
  symlinkSync(join(f.base, "secret.txt"), join(dist, "leak.txt"));
  symlinkSync(f.base, join(dist, "up"), "dir");
  const { resolveInside } = await import("../server/branch-preview-serve.mjs");
  assert.ok(resolveInside(dist, "/index.html"));
  assert.equal(resolveInside(dist, "/leak.txt"), null);
  assert.equal(resolveInside(dist, "/up/secret.txt"), null);
  assert.equal(resolveInside(dist, "/../secret.txt"), null);
});

test("resolved count: fix before the pin does not count; after counts; after refresh past the fix stops", async (t) => {
  const f = fixture(t);
  // fix commit BEFORE the pin
  const before = commit(f.repo, "fixed.txt", "ok", "early fix");
  const p = await start(f);
  f.cleanup(() => stop(f));
  const early = await addHit({ project: "demo", ref: "feat/x", sha: p.pinnedSha, text: "early", repro: ["node", "check.mjs"], home: f.home });
  await verifyHit({ project: "demo", repoRoot: f.repo, root: f.root, home: f.home, id: early.id }); // resolves at current tip == pin
  assert.equal(previewStatus({ project: "demo", ref: "feat/x", home: f.home }).resolved, 0);
  // later fix after the pin
  commit(f.repo, "later.txt", "1", "later");
  writeFileSync(join(f.repo, "check2.mjs"), "import {existsSync} from 'node:fs'; process.exit(existsSync('later.txt') ? 0 : 1);\n");
  git(f.repo, "add", "-A"); git(f.repo, "commit", "-q", "-m", "add check2");
  // hit whose repro passes only on a later commit: record it open, then fix
  const h = await addHit({ project: "demo", ref: "feat/x", sha: p.pinnedSha, text: "needs later", repro: ["node", "check2.mjs"], home: f.home });
  await verifyHit({ project: "demo", repoRoot: f.repo, root: f.root, home: f.home, id: h.id });
  assert.equal(previewStatus({ project: "demo", ref: "feat/x", home: f.home }).resolved, 1);
  const r = await start(f, { refresh: true });
  assert.equal(r.resolved, 0);
  assert.ok(before);
});
