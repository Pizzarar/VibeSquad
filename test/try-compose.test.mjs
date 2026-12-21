import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listPreviews, stopPreview } from "../server/branch-preview.mjs";
import { TryComposeError, addTake, composeTakes, journalDecision, listCompositions, readComposition, setTakeStatus, startComposition, tryStateDir } from "../server/try-compose.mjs";
import { tryComposeEnabled } from "../server/try-compose-flag.mjs";

// the dir name has a space on purpose: shell hooks/paths in these tests must be quoted
const tmp = join(process.env.VS_TEST_TMPDIR || join(process.env.HOME, ".cache", "vs-test-tmp"), "try a1");
const q = (x) => "'" + String(x).replace(/'/g, "'\\''") + "'";
const sdir = (f) => tryStateDir("demo", { home: f.home, repoRoot: f.repo });
const setHook = (f, body) => { const h = join(f.repo, ".git", "hooks", "reference-transaction"); writeFileSync(h, `#!/bin/sh\n${body}\n`); chmodSync(h, 0o755); };
const clearHook = (f) => rmSync(join(f.repo, ".git", "hooks", "reference-transaction"), { force: true });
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
  assert.deepEqual(readdirSync(sdir(f)).filter((x) => x.endsWith(".reserve")), []);
  const r3 = composeTakes({ project: "demo", repoRoot: f.repo, takes: [{ id: "b", ref: "t2" }], home: f.home, ...on });
  assert.equal(r3.n, 3);
});

test("M1: a reserved number (concurrent writer mid-build) is not reused", (t) => {
  const f = fixture(t);
  mkdirSync(sdir(f), { recursive: true });
  writeFileSync(join(sdir(f), "1.reserve"), "");
  const rec = composeTakes({ project: "demo", repoRoot: f.repo, takes: [{ id: "a", ref: "t1" }], home: f.home, ...on });
  assert.equal(rec.n, 2);
  assert.ok(existsSync(join(sdir(f), "1.reserve")));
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
  mkdirSync(join(sdir(f), `1.json.${process.pid}.tmp`));
  assert.throws(() => setTakeStatus({ project: "demo", n: 1, takeId: "k2", status: "excluded", home: f.home, ...on }), /EISDIR/);
  const disk = readComposition("demo", 1, { home: f.home });
  assert.equal(disk.tipSha, rec.tipSha);
  assert.equal(disk.takes[1].status, "included");
  assert.equal(git(f.repo, "rev-parse", rec.branch), disk.tipSha);
  assert.ok(!existsSync(join(sdir(f), "1.lock")), "lock released after failure");
});

test("H2: a journal write racing the ref update (other process) survives", async (t) => {
  const f = fixture(t);
  composeTakes({ project: "demo", repoRoot: f.repo, takes: ["t1", "t2"].map((r, i) => ({ id: `k${i + 1}`, ref: r })), home: f.home, ...on });
  const dirp = join(f.home, "..");
  const done = join(dirp, "child.done"), fired = join(dirp, "fired");
  const mod = new URL("../server/try-compose.mjs", import.meta.url).href;
  writeFileSync(join(dirp, "child.mjs"), `import { journalDecision } from ${JSON.stringify(mod)};\nimport { writeFileSync } from "node:fs";\njournalDecision({ project: "demo", n: 1, note: "raced", home: ${JSON.stringify(f.home)}, env: { VS_TRY_COMPOSE: "1" } });\nwriteFileSync(${JSON.stringify(done)}, "ok");\n`);
  setHook(f, `[ "$1" = prepared ] || exit 0\n[ -e ${q(fired)} ] && exit 0\n: > ${q(fired)}\nnohup ${q(process.execPath)} ${q(join(dirp, "child.mjs"))} >/dev/null 2>&1 </dev/null &\nsleep 0.5\nexit 0`);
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

const decide = (f) => journalDecision({ project: "demo", n: 1, note: "after", home: f.home, ...on });
const two = (f) => composeTakes({ project: "demo", repoRoot: f.repo, takes: ["t1", "t2"].map((r, i) => ({ id: `k${i + 1}`, ref: r })), home: f.home, ...on });
const noRef = (f, ref) => spawnSync("git", ["show-ref", "--verify", "--quiet", ref], { cwd: f.repo }).status === 1;
const REJECT = '[ "$1" = prepared ] && exit 1\nexit 0';

test("H1: compose, initial record save fails -> no branch, no marker; next compose works", (t) => {
  const f = fixture(t);
  mkdirSync(sdir(f), { recursive: true });
  mkdirSync(join(sdir(f), `1.json.${process.pid}.tmp`));
  assert.throws(() => two(f), /EISDIR/);
  assert.ok(noRef(f, "refs/heads/try/demo/1"), "no orphan branch");
  assert.deepEqual(readdirSync(sdir(f)).filter((x) => x.endsWith(".reserve")), []);
  rmSync(join(sdir(f), `1.json.${process.pid}.tmp`), { recursive: true });
  assert.equal(two(f).n, 1);
});

test("H1: compose, update-ref rejected -> pending record; next operation recreates the ref", (t) => {
  const f = fixture(t);
  setHook(f, REJECT);
  assert.throws(() => two(f), (e) => e.code === "REF_FAILED");
  const pending = readComposition("demo", 1, { home: f.home });
  assert.equal(pending.state, "pending");
  assert.ok(noRef(f, "refs/heads/try/demo/1"));
  clearHook(f);
  decide(f);
  assert.equal(readComposition("demo", 1, { home: f.home }).state, "committed");
  assert.equal(git(f.repo, "rev-parse", "try/demo/1"), pending.tipSha);
  assert.deepEqual(readdirSync(sdir(f)).filter((x) => x.endsWith(".reserve")), []);
});

test("H1: exclude, update-ref rejected -> ref lags, record wins; next operation moves the ref to the record", (t) => {
  const f = fixture(t);
  const rec0 = two(f);
  setHook(f, REJECT);
  assert.throws(() => setTakeStatus({ project: "demo", n: 1, takeId: "k2", status: "excluded", home: f.home, ...on }), (e) => e.code === "REF_FAILED");
  const pending = readComposition("demo", 1, { home: f.home });
  assert.equal(pending.state, "pending");
  assert.notEqual(pending.tipSha, rec0.tipSha);
  assert.equal(git(f.repo, "rev-parse", "try/demo/1"), rec0.tipSha, "ref lags");
  clearHook(f);
  decide(f);
  assert.equal(git(f.repo, "rev-parse", "try/demo/1"), pending.tipSha);
  assert.equal(readComposition("demo", 1, { home: f.home }).state, "committed");
});

test("H1: exclude, final save fails after the ref moved -> next operation marks committed; ref stays at record tip", (t) => {
  const f = fixture(t);
  two(f);
  const squat = join(sdir(f), `1.json.${process.pid}.tmp`);
  // the first save succeeds; the hook (runs inside update-ref) squats the temp path so the second save fails
  setHook(f, `[ "$1" = prepared ] && mkdir ${q(squat)}\nexit 0`);
  assert.throws(() => setTakeStatus({ project: "demo", n: 1, takeId: "k2", status: "excluded", home: f.home, ...on }), /EISDIR/);
  const pending = readComposition("demo", 1, { home: f.home });
  assert.equal(pending.state, "pending");
  assert.equal(git(f.repo, "rev-parse", "try/demo/1"), pending.tipSha, "ref already at the record tip");
  clearHook(f); rmSync(squat, { recursive: true });
  decide(f);
  assert.equal(readComposition("demo", 1, { home: f.home }).state, "committed");
  assert.equal(git(f.repo, "rev-parse", "try/demo/1"), pending.tipSha);
});

test("H1: a ref that disagrees with a committed record is reset to the record (no REF_FAILED forever)", (t) => {
  const f = fixture(t);
  const rec = two(f);
  git(f.repo, "update-ref", "refs/heads/try/demo/1", git(f.repo, "rev-parse", "t4"));
  decide(f);
  assert.equal(git(f.repo, "rev-parse", "try/demo/1"), rec.tipSha);
  setTakeStatus({ project: "demo", n: 1, takeId: "k2", status: "excluded", home: f.home, ...on });
});

test("H2: an aged lock held by a LIVE pid is not stolen", (t) => {
  const f = fixture(t);
  two(f);
  const lock = join(sdir(f), "1.lock");
  writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname(), start: "2020-01-01T00:00:00Z", token: "live" }));
  const old = new Date(Date.now() - 3600_000);
  utimesSync(lock, old, old);
  assert.throws(() => journalDecision({ project: "demo", n: 1, note: "x", home: f.home, lockWaitMs: 200, ...on }), (e) => e.code === "LOCKED");
  assert.ok(existsSync(lock), "live owner's lock intact");
});

test("H2: a lock whose owner pid is dead (same host) is stolen; a foreign-host lock is not", (t) => {
  const f = fixture(t);
  two(f);
  const lock = join(sdir(f), "1.lock");
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;
  writeFileSync(lock, JSON.stringify({ pid: Number(dead), host: hostname(), start: "x", token: "dead" }));
  assert.equal(decide(f).journal.at(-1).note, "after");
  writeFileSync(lock, JSON.stringify({ pid: Number(dead), host: "some-other-host", start: "x", token: "far" }));
  assert.throws(() => journalDecision({ project: "demo", n: 1, note: "x", home: f.home, lockWaitMs: 200, ...on }), (e) => e.code === "LOCKED");
});

test("M1: two repos sharing project + home never share numbers or state", (t) => {
  const a = fixture(t), b = fixture(t);
  const ra = composeTakes({ project: "demo", repoRoot: a.repo, takes: [{ id: "a", ref: "t1" }], home: a.home, ...on });
  const rb = composeTakes({ project: "demo", repoRoot: b.repo, takes: [{ id: "b", ref: "t2" }], home: a.home, ...on });
  assert.equal(ra.n, 1); assert.equal(rb.n, 1);
  assert.notEqual(tryStateDir("demo", { home: a.home, repoRoot: a.repo }), tryStateDir("demo", { home: a.home, repoRoot: b.repo }));
  assert.equal(readComposition("demo", 1, { home: a.home, repoRoot: b.repo }).takes[0].id, "b");
  assert.equal(readComposition("demo", 1, { home: a.home, repoRoot: a.repo }).takes[0].id, "a");
  assert.throws(() => readComposition("demo", 1, { home: a.home }), (e) => e.code === "AMBIGUOUS_REPO");
  assert.equal(setTakeStatus({ project: "demo", n: 1, takeId: "b", status: "excluded", home: a.home, repoRoot: b.repo, ...on }).takes[0].status, "excluded");
  assert.equal(readComposition("demo", 1, { home: a.home, repoRoot: a.repo }).takes[0].status, "included");
});
