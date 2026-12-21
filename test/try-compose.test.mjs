import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { listPreviews, stopPreview } from "../server/branch-preview.mjs";
import { TryComposeError, addTake, composeTakes, journalDecision, listCompositions, readComposition, setTakeStatus, startComposition } from "../server/try-compose.mjs";
import { tryComposeEnabled } from "../server/try-compose-flag.mjs";

const tmp = process.env.VS_TEST_TMPDIR || join(process.env.HOME, ".cache", "vs-test-tmp", "try-a1");
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }).trim();
// Fixture response is built from the take files in the checkout, so a stale/wrong tip serves different content.
const fakeBuild = async (cwd) => { mkdirSync(join(cwd, "dist"), { recursive: true }); writeFileSync(join(cwd, "dist", "index.html"), `<h1>${readdirSync(cwd).filter((f) => /^[a-d]\.txt$/.test(f)).sort().join(",")}</h1>`); };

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
  assert.match(await (await fetch(s1.preview.url)).text(), /a\.txt,b\.txt,c\.txt<\/h1>/);

  const rec2 = addTake({ project: "demo", n: 1, take: { id: "k4", ref: "t4" }, home: f.home, ...on });
  assert.equal(rec2.n, 2);
  assert.equal(rec2.takes.length, 4);
  const s2 = await startComposition({ project: "demo", n: 2, repoRoot: f.repo, home: f.home, root: f.root, build: fakeBuild, ...on });
  assert.notEqual(s2.preview.port, s1.preview.port);
  // running Try 1 unchanged and still serving; record 1 not mutated
  assert.match(await (await fetch(s1.preview.url)).text(), /a\.txt,b\.txt,c\.txt<\/h1>/); // URL1 still serves 3 takes
  assert.match(await (await fetch(s2.preview.url)).text(), /a\.txt,b\.txt,c\.txt,d\.txt<\/h1>/); // URL2 serves 4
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

test("H1: exclude + decision during the preview build are not lost; ref agrees with tipSha", async (t) => {
  const f = fixture(t);
  composeTakes({ project: "demo", repoRoot: f.repo, takes: ["t1", "t2"].map((r, i) => ({ id: `k${i + 1}`, ref: r })), home: f.home, ...on });
  const build = async (cwd) => {
    await fakeBuild(cwd);
    setTakeStatus({ project: "demo", n: 1, takeId: "k2", status: "excluded", home: f.home, ...on });
    journalDecision({ project: "demo", n: 1, note: "mid-build", home: f.home, ...on });
  };
  const s = await startComposition({ project: "demo", n: 1, repoRoot: f.repo, home: f.home, root: f.root, build, ...on });
  assert.equal(s.takes[1].status, "excluded");
  assert.ok(s.journal.some((j) => j.kind === "decision" && j.note === "mid-build"));
  assert.ok(s.preview && s.journal.some((j) => j.kind === "preview"));
  assert.equal(git(f.repo, "rev-parse", s.branch), s.tipSha);
  assert.deepEqual(readComposition("demo", 1, { home: f.home }), s);
});

test("M1: a pre-existing sibling ref is never overwritten; number is skipped; reservation markers cleaned", (t) => {
  const f = fixture(t);
  git(f.repo, "branch", "try/demo/1", "t4");
  const t4 = git(f.repo, "rev-parse", "t4");
  const rec = composeTakes({ project: "demo", repoRoot: f.repo, takes: [{ id: "a", ref: "t1" }], home: f.home, ...on });
  assert.equal(git(f.repo, "rev-parse", "try/demo/1"), t4);
  assert.equal(rec.n, 2);
  assert.equal(git(f.repo, "rev-parse", rec.branch), rec.tipSha);
  assert.deepEqual(readdirSync(join(f.home, "try-compose", "demo")).filter((x) => x.endsWith(".reserve")), []);
  const r3 = composeTakes({ project: "demo", repoRoot: f.repo, takes: [{ id: "b", ref: "t2" }], home: f.home, ...on });
  assert.equal(r3.n, 3);
});

test("M1: a reserved number (concurrent writer mid-build) is not reused", (t) => {
  const f = fixture(t);
  mkdirSync(join(f.home, "try-compose", "demo"), { recursive: true });
  writeFileSync(join(f.home, "try-compose", "demo", "1.reserve"), "");
  const rec = composeTakes({ project: "demo", repoRoot: f.repo, takes: [{ id: "a", ref: "t1" }], home: f.home, ...on });
  assert.equal(rec.n, 2);
  assert.ok(existsSync(join(f.home, "try-compose", "demo", "1.reserve")));
});

test("M3: take files with spaces, quotes and non-ASCII are recorded unquoted", (t) => {
  const f = fixture(t);
  const odd = 'sp ace "q" ünï.txt';
  git(f.repo, "checkout", "-q", "-b", "todd", "master"); writeFileSync(join(f.repo, odd), "x\n"); git(f.repo, "add", "."); git(f.repo, "commit", "-q", "-m", "odd"); git(f.repo, "checkout", "-q", "master");
  const rec = composeTakes({ project: "demo", repoRoot: f.repo, takes: [{ id: "o", ref: "todd" }], home: f.home, ...on });
  assert.deepEqual(rec.takes[0].files, [odd]);
});

test("existing try/<project> branch: fast clear error, no hang", (t) => {
  const f = fixture(t);
  git(f.repo, "branch", "try/demo", "master");
  assert.throws(() => composeTakes({ project: "demo", repoRoot: f.repo, takes: [{ id: "a", ref: "t1" }], home: f.home, ...on }), (e) => e instanceof TryComposeError && e.code === "REF_CONFLICT");
  assert.deepEqual(listCompositions("demo", { home: f.home }), []);
});

test("alongside composition: inherited exclusion applied before publish; record matches tree", (t) => {
  const f = fixture(t);
  composeTakes({ project: "demo", repoRoot: f.repo, takes: [{ id: "first", ref: "t1" }, { id: "second", ref: "t2" }], home: f.home, ...on });
  setTakeStatus({ project: "demo", n: 1, takeId: "first", status: "excluded", home: f.home, ...on });
  const rec = addTake({ project: "demo", n: 1, take: { id: "third", ref: "t3" }, home: f.home, ...on });
  const tree = git(f.repo, "ls-tree", "-r", "--name-only", rec.branch).split("\n");
  assert.ok(!tree.includes("a.txt") && tree.includes("b.txt") && tree.includes("c.txt"));
  assert.equal(rec.takes.find((x) => x.id === "first").mergedSha, null);
  assert.deepEqual(rec.takes.find((x) => x.id === "first").files, []);
  assert.ok(!rec.journal.some((j) => j.kind === "take" && j.takeId === "first"));
  assert.equal(git(f.repo, "rev-parse", rec.branch), rec.tipSha);
  assert.deepEqual(readComposition("demo", rec.n, { home: f.home }).takes.map((x) => x.status), ["excluded", "included", "included"]);
});

test("H1: injected save failure leaves the branch at the record tip (ref rolled back)", (t) => {
  const f = fixture(t);
  const rec = composeTakes({ project: "demo", repoRoot: f.repo, takes: ["t1", "t2"].map((r, i) => ({ id: `k${i + 1}`, ref: r })), home: f.home, ...on });
  // a directory squatting on the temp path makes writeFileSync fail with EISDIR
  mkdirSync(join(f.home, "try-compose", "demo", `1.json.${process.pid}.tmp`));
  assert.throws(() => setTakeStatus({ project: "demo", n: 1, takeId: "k2", status: "excluded", home: f.home, ...on }), /EISDIR/);
  const disk = readComposition("demo", 1, { home: f.home });
  assert.equal(disk.tipSha, rec.tipSha);
  assert.equal(disk.takes[1].status, "included");
  assert.equal(git(f.repo, "rev-parse", rec.branch), disk.tipSha);
  assert.ok(!existsSync(join(f.home, "try-compose", "demo", "1.lock")), "lock released after failure");
});

test("H2: a journal write racing the ref update (other process) survives", async (t) => {
  const f = fixture(t);
  composeTakes({ project: "demo", repoRoot: f.repo, takes: ["t1", "t2"].map((r, i) => ({ id: `k${i + 1}`, ref: r })), home: f.home, ...on });
  const dirp = join(f.home, "..");
  const done = join(dirp, "child.done"), fired = join(dirp, "fired");
  const mod = new URL("../server/try-compose.mjs", import.meta.url).href;
  writeFileSync(join(dirp, "child.mjs"), `import { journalDecision } from ${JSON.stringify(mod)};\nimport { writeFileSync } from "node:fs";\njournalDecision({ project: "demo", n: 1, note: "raced", home: ${JSON.stringify(f.home)}, env: { VS_TRY_COMPOSE: "1" } });\nwriteFileSync(${JSON.stringify(done)}, "ok");\n`);
  const hook = join(f.repo, ".git", "hooks", "reference-transaction");
  writeFileSync(hook, `#!/bin/sh\n[ "$1" = prepared ] || exit 0\n[ -e ${fired} ] && exit 0\n: > ${fired}\nnohup ${process.execPath} ${join(dirp, "child.mjs")} >/dev/null 2>&1 </dev/null &\nsleep 0.5\nexit 0\n`);
  chmodSync(hook, 0o755);
  setTakeStatus({ project: "demo", n: 1, takeId: "k2", status: "excluded", home: f.home, ...on });
  assert.ok(existsSync(fired), "hook fired during update-ref");
  for (let i = 0; i < 200 && !existsSync(done); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(existsSync(done), "child finished");
  const rec = readComposition("demo", 1, { home: f.home });
  assert.ok(rec.journal.some((j) => j.kind === "decision" && j.note === "raced"), "racing decision kept");
  assert.ok(rec.journal.some((j) => j.kind === "status"), "status entry kept");
  assert.equal(git(f.repo, "rev-parse", rec.branch), rec.tipSha);
});

test("L1: excluded/rejected takes carry no stale mergedSha/files", (t) => {
  const f = fixture(t);
  composeTakes({ project: "demo", repoRoot: f.repo, takes: ["t1", "t2"].map((r, i) => ({ id: `k${i + 1}`, ref: r })), home: f.home, ...on });
  const ex = setTakeStatus({ project: "demo", n: 1, takeId: "k1", status: "excluded", home: f.home, ...on });
  assert.equal(ex.takes[0].mergedSha, null);
  assert.deepEqual(ex.takes[0].files, []);
  const rj = setTakeStatus({ project: "demo", n: 1, takeId: "k2", status: "rejected", home: f.home, ...on });
  assert.equal(rj.takes[1].mergedSha, null);
  assert.deepEqual(rj.takes[1].files, []);
});
