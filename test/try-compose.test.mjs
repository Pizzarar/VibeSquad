import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { listPreviews, stopPreview } from "../server/branch-preview.mjs";
import { TryComposeError, addTake, composeTakes, journalDecision, listCompositions, readComposition, setTakeStatus, startComposition } from "../server/try-compose.mjs";
import { tryComposeEnabled } from "../server/try-compose-flag.mjs";

const tmp = process.env.VS_TEST_TMPDIR || join(process.env.HOME, ".cache", "vs-test-tmp", "try-a1");
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }).trim();
const fakeBuild = async (cwd) => { mkdirSync(join(cwd, "dist"), { recursive: true }); writeFileSync(join(cwd, "dist", "index.html"), "<h1>c</h1>"); };

function fixture(t) {
  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "tc-"));
  const repo = join(base, "repo"), root = join(base, "scratch"), home = join(base, "home");
  for (const d of [repo, root, home]) mkdirSync(d);
  git(repo, "init", "-q", "-b", "master");
  writeFileSync(join(repo, "shared.txt"), "line\n");
  git(repo, "add", "."); git(repo, "commit", "-q", "-m", "base");
  const mk = (name, f, body) => { git(repo, "checkout", "-q", "-b", name, "master"); writeFileSync(join(repo, f), body); git(repo, "add", "."); git(repo, "commit", "-q", "-m", name); git(repo, "checkout", "-q", "master"); };
  mk("t1", "a.txt", "a\n"); mk("t2", "b.txt", "b\n"); mk("t3", "c.txt", "c\n"); mk("t4", "d.txt", "d\n"); mk("tx", "shared.txt", "changed\n");
  mk("ty", "shared.txt", "other\n");
  t.after(async () => {
    for (const p of listPreviews("demo", { home })) { try { await stopPreview({ project: "demo", ref: p.ref, repoRoot: repo, root, home }); } catch {} }
    rmSync(base, { recursive: true, force: true });
  });
  return { repo, root, home };
}
const on = { env: { VS_TRY_COMPOSE: "1" } };

test("flag defaults off and gates writes", (t) => {
  assert.equal(tryComposeEnabled({}), false);
  assert.equal(tryComposeEnabled({ VS_TRY_COMPOSE: "1" }), true);
  const f = fixture(t);
  assert.throws(() => composeTakes({ project: "demo", repoRoot: f.repo, takes: [{ id: "a", ref: "t1" }], home: f.home, env: {} }), (e) => e instanceof TryComposeError && e.code === "FLAG_OFF");
  assert.deepEqual(listCompositions("demo", { home: f.home }), []);
});

test("compose 3 takes: forked branch, ordered takes, master untouched, preview on own port; 4th arrives alongside", async (t) => {
  const f = fixture(t);
  const master = git(f.repo, "rev-parse", "master");
  const rec = composeTakes({ project: "demo", repoRoot: f.repo, takes: ["t1", "t2", "t3"].map((r, i) => ({ id: `k${i + 1}`, ref: r })), home: f.home, ...on });
  assert.equal(rec.branch, "try/demo/1");
  assert.equal(rec.baseSha, master);
  assert.deepEqual(rec.takes.map((x) => [x.id, x.status]), [["k1", "included"], ["k2", "included"], ["k3", "included"]]);
  assert.equal(git(f.repo, "rev-parse", "master"), master);
  assert.equal(git(f.repo, "rev-parse", rec.branch), rec.tipSha);
  assert.equal(git(f.repo, "ls-tree", "--name-only", rec.tipSha).split("\n").filter((x) => /^[abc]\.txt$/.test(x)).length, 3);

  const s1 = await startComposition({ project: "demo", n: 1, repoRoot: f.repo, home: f.home, root: f.root, build: fakeBuild, ...on });
  assert.match(s1.preview.url, /^http:\/\/127\.0\.0.1:\d+\/$/);
  assert.equal((await fetch(s1.preview.url)).status, 200);

  const rec2 = addTake({ project: "demo", n: 1, take: { id: "k4", ref: "t4" }, home: f.home, ...on });
  assert.equal(rec2.n, 2);
  assert.equal(rec2.takes.length, 4);
  const s2 = await startComposition({ project: "demo", n: 2, repoRoot: f.repo, home: f.home, root: f.root, build: fakeBuild, ...on });
  assert.notEqual(s2.preview.port, s1.preview.port);
  // running Try 1 unchanged and still serving; record 1 not mutated
  assert.equal((await fetch(s1.preview.url)).status, 200);
  const again = readComposition("demo", 1, { home: f.home });
  assert.equal(again.takes.length, 3);
  assert.equal(again.preview.pinnedSha, s1.preview.pinnedSha);
  assert.equal(listCompositions("demo", { home: f.home }).length, 2);
});

test("conflicting take is left out and journaled; exclude rebuilds tip; decisions journal; bad input fails", (t) => {
  const f = fixture(t);
  const rec = composeTakes({ project: "demo", repoRoot: f.repo, takes: [{ id: "x", ref: "tx" }, { id: "y", ref: "ty" }, { id: "z", ref: "t1" }], home: f.home, ...on });
  assert.deepEqual(rec.takes.map((x) => x.status), ["included", "conflict", "included"]);
  assert.ok(rec.journal.some((j) => j.kind === "conflict" && j.takeId === "y"));
  const ex = setTakeStatus({ project: "demo", n: 1, takeId: "x", status: "excluded", note: "n", home: f.home, ...on });
  assert.notEqual(ex.tipSha, rec.tipSha);
  assert.equal(git(f.repo, "show", `${ex.tipSha}:shared.txt`), "other"); // y no longer conflicts once x is out
  assert.equal(ex.takes[1].status, "included");
  const d = journalDecision({ project: "demo", n: 1, note: "assent simulated", home: f.home, ...on });
  assert.equal(d.journal.at(-1).kind, "decision");
  assert.throws(() => composeTakes({ project: "demo", repoRoot: f.repo, takes: [{ id: "q", ref: "nope" }], home: f.home, ...on }));
  assert.throws(() => composeTakes({ project: "demo", repoRoot: f.repo, takes: [{ id: "q", ref: "t1" }, { id: "q", ref: "t2" }], home: f.home, ...on }), (e) => e.code === "BAD_TAKE");
  assert.throws(() => setTakeStatus({ project: "demo", n: 1, takeId: "x", status: "weird", home: f.home, ...on }), (e) => e.code === "BAD_STATUS");
});
