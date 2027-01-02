// idea-1782 / idea-1785 (@bug): the cross-family review guard counts as writers only the runs that wrote the branch (or the
// reviewed range from a review-base / review-range label), judged from git commits + each run's runner log. Fail closed:
// a missing log, a live run, an unexplained commit, an empty scope or a throwing loader = every candidate run counts, and a
// label can only ADD families. Temp homes and temp git repos only: never reads the host's ~/.vibesquad.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import test from "node:test";
import { inspectReview, promiseWriters, reviewStamp, verifyReview } from "../server/review-risk.mjs";
import { clearVerdicts, recordVerdict } from "./helpers/recorded-verdict.mjs";
import { MAX_BRANCH_COMMITS, MAX_RUN_LOG_BYTES, defaultGit, isCleanMerge, loadWriterEvidence, observeWorktree, readRunActivity, reviewScope } from "../server/review-writer-evidence.mjs";
import { createManagedWorktree } from "../server/team-worktrees.mjs";
import {
  CLAUDE_CROSS_LABEL,
  claudeCrossLabelText,
  claudeModelKeyOf,
  COMMIT_SLACK_AFTER_MS,
  cumulativeWriters,
  resolveWriterFamilies,
  reviewRangeBaseOf,
  runActivityFromLog,
  pathOutsideCwd,
  READ_ONLY_PROGRAMS,
  observedNoChangeSince,
  OBSERVED_CHANGE_SLACK_MS,
  shellMayWrite,
  toolCallMayWrite,
  toolCallWriteEffect,
  writerFamiliesFromAgents,
  writerRunsByEvidence,
} from "../server/review-writer.mjs";

const UNIT = "unit-ev-test";
const CWD = `/home/u/.vibesquad/worktrees/VibeSquad/${UNIT}`;
const T0 = Date.parse("2026-12-06T12:00:00Z");
const MIN = 60 * 1000;

const run = (id, provider, model, extra = {}) => ({
  id,
  provider,
  model,
  cwd: CWD,
  status: "idle",
  title: "Bug · unit",
  labels: { role: "worker", profile: "Implement", team: "vibesquad", lane: "bug-chaser" },
  chainProvenance: {
    createdRespawnOf: null,
    respawnOfMalformed: false,
    respawnOfMutated: false,
    createdRespawnedAs: false,
    respawnedAsMutated: false,
    targetStampSeen: false,
  },
  ...extra,
});
const CLAUDE = run("rn-claude1", "claude", "claude-opus-5-5");
const GEMINI = run("rn-gemini1", "antigravity-cli", "gemini-4-neon");
const commit = (sha, ms, extra = {}) => ({ sha, authorMs: ms, commitMs: ms, merge: false, inScope: true, ...extra });
const act = (startMs, endMs, writeMs = []) => ({ startMs, endMs, writeMs });
/** idea-2950 A: activity whose may-write calls are `maybeMs` (uncertain) plus `effectMs` (structured edits). */
const act2 = (startMs, endMs, maybeMs = [], effectMs = []) => ({ startMs, endMs, writeMs: [...maybeMs, ...effectMs].sort((a, b) => a - b), effectMs, cwd: CWD });
const ids = (r) => r.runs.map((a) => a.id).sort();
/** resolveWriterFamilies' family fields only (idea-1798 adds writerModels / writerModelsKnown / tips, asserted separately). */
const core = ({ writerModels, records, writerModelsKnown, tips, tipBranch, ...rest }) => rest;


// ---- writerRunsByEvidence / resolveWriterFamilies (pure, evidence handed in)

test("a cancelled run with no commits and only read-only calls is not a writer; the committing run is", () => {
  const ev = {
    commits: [commit("c1", T0 + 5 * MIN)],
    activity: { "rn-claude1": act(T0, T0 + 10 * MIN, [T0 + 4 * MIN]), "rn-gemini1": act(T0 + 20 * MIN, T0 + 25 * MIN, []) },
  };
  const cancelled = { ...GEMINI, status: "closed" };
  const r = writerRunsByEvidence([CLAUDE, cancelled], ev);
  assert.equal(r.fallback, false);
  assert.deepEqual(ids(r), ["rn-claude1"]);
  assert.deepEqual(writerFamiliesFromAgents(UNIT, [CLAUDE, cancelled], ev), ["claude"]);
  // Without evidence: every candidate (pre-1782).
  assert.deepEqual(writerFamiliesFromAgents(UNIT, [CLAUDE, cancelled]), ["claude", "gemini"]);
});

test("a run that committed is a writer even with no may-write call logged after its commit", () => {
  const ev = { commits: [commit("c1", T0 + 20 * MIN + 30 * 1000)], activity: { "rn-claude1": act(T0, T0 + 10 * MIN, []), "rn-gemini1": act(T0 + 20 * MIN, T0 + 25 * MIN, []) } };
  assert.deepEqual(ids(writerRunsByEvidence([CLAUDE, GEMINI], ev)), ["rn-gemini1"]);
  // A commit a few seconds after the run's last logged event is still its own (slack), and its author OR committer time counts.
  const late = { commits: [commit("c1", T0 + 25 * MIN + COMMIT_SLACK_AFTER_MS - 1000, { authorMs: 0 })], activity: ev.activity };
  assert.deepEqual(ids(writerRunsByEvidence([CLAUDE, GEMINI], late)), ["rn-gemini1"]);
});

test("a run with may-write calls after its last own commit (or with none) counts: edits left for someone else", () => {
  // Gemini never committed but edited; Claude committed its work later.
  const ev = {
    commits: [commit("c1", T0 + 30 * MIN)],
    activity: { "rn-gemini1": act(T0, T0 + 10 * MIN, [T0 + 5 * MIN]), "rn-claude1": act(T0 + 20 * MIN, T0 + 35 * MIN, [T0 + 25 * MIN]) },
  };
  assert.deepEqual(ids(writerRunsByEvidence([CLAUDE, GEMINI], ev)), ["rn-claude1", "rn-gemini1"]);
  // Gemini committed at +5 min then edited again at +8 min without committing: still a writer.
  const after = {
    commits: [commit("c0", T0 + 5 * MIN), commit("c1", T0 + 30 * MIN)],
    activity: { ...ev.activity, "rn-gemini1": act(T0, T0 + 10 * MIN, [T0 + 4 * MIN, T0 + 8 * MIN]) },
  };
  assert.deepEqual(ids(writerRunsByEvidence([CLAUDE, GEMINI], after)), ["rn-claude1", "rn-gemini1"]);
  // A may-write call in the same second as its own commit (the `git commit` call itself) is not "after" it.
  const same = {
    commits: [commit("c1", T0 + 30 * MIN)],
    activity: { "rn-claude1": act(T0 + 20 * MIN, T0 + 35 * MIN, [T0 + 30 * MIN + 900]), "rn-gemini1": act(T0, T0 + 10 * MIN, []) },
  };
  assert.deepEqual(ids(writerRunsByEvidence([CLAUDE, { ...GEMINI, status: "error" }], same)), ["rn-claude1"]);
});

test("a run with no runner log, a live run, or a run with no known lifetime counts (cannot tell)", () => {
  const commits = [commit("c1", T0 + 30 * MIN)];
  const claudeAct = act(T0 + 20 * MIN, T0 + 35 * MIN, []);
  // No log: activity null; lifetime from createdAt/updatedAt so the commit check can still run.
  const noLog = { ...GEMINI, createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0 + 10 * MIN).toISOString() };
  assert.deepEqual(ids(writerRunsByEvidence([CLAUDE, noLog], { commits, activity: { "rn-claude1": claudeAct, "rn-gemini1": null } })), ["rn-claude1", "rn-gemini1"]);
  // Live (running, or no status at all): may still write.
  for (const status of ["running", "initializing", "", undefined]) {
    const live = { ...GEMINI, status };
    const ev = { commits, activity: { "rn-claude1": claudeAct, "rn-gemini1": act(T0, T0 + 10 * MIN, []) } };
    assert.deepEqual(ids(writerRunsByEvidence([CLAUDE, live], ev)), ["rn-claude1", "rn-gemini1"], `status=${status}`);
  }
  // No lifetime at all (no log, no timestamps): the commit cannot be placed -> unexplained -> fallback to every run.
  const blind = writerRunsByEvidence([{ ...CLAUDE, createdAt: undefined }, GEMINI], { commits, activity: {} });
  assert.equal(blind.fallback, true);
  assert.deepEqual(ids(blind), ["rn-claude1", "rn-gemini1"]);
});

test("an in-scope non-merge commit no candidate run explains -> every candidate counts (fallback); merges are skipped", () => {
  const activity = { "rn-claude1": act(T0 + 20 * MIN, T0 + 35 * MIN, []), "rn-gemini1": act(T0, T0 + 10 * MIN, []) };
  const lead = writerRunsByEvidence([CLAUDE, GEMINI], { commits: [commit("c1", T0 + 30 * MIN), commit("lead", T0 + 60 * MIN)], activity });
  assert.equal(lead.fallback, true);
  assert.deepEqual(ids(lead), ["rn-claude1", "rn-gemini1"]);
  // A merge commit outside every lifetime (a lead's back-merge) does not force the fallback.
  const merged = writerRunsByEvidence([CLAUDE, GEMINI], { commits: [commit("c1", T0 + 30 * MIN), commit("m", T0 + 60 * MIN, { merge: true })], activity });
  assert.equal(merged.fallback, false);
  assert.deepEqual(ids(merged), ["rn-claude1"]);
  // An out-of-scope unexplained commit does not force it either (range mode).
  const outOfScope = writerRunsByEvidence([CLAUDE, GEMINI], { commits: [commit("c1", T0 + 30 * MIN), commit("old", T0 - 60 * MIN, { inScope: false })], activity });
  assert.equal(outOfScope.fallback, false);
  // No commits array at all: fallback.
  assert.equal(writerRunsByEvidence([CLAUDE, GEMINI], { activity }).fallback, true);
  assert.equal(writerRunsByEvidence([CLAUDE, GEMINI], null).fallback, true);
});

test("range scope: only runs that wrote base..tip count; an empty range keeps every candidate", async () => {
  // Gemini wrote the first commit (now below the review base), Claude the delta.
  const commits = [commit("g1", T0 + 5 * MIN, { inScope: false }), commit("c1", T0 + 30 * MIN)];
  const activity = { "rn-gemini1": act(T0, T0 + 10 * MIN, [T0 + 4 * MIN]), "rn-claude1": act(T0 + 20 * MIN, T0 + 35 * MIN, [T0 + 25 * MIN]) };
  const agents = [CLAUDE, GEMINI];
  const seen = [];
  const evidence = async (req) => (seen.push(req), { commits, activity, range: true });
  const got = await resolveWriterFamilies({ labels: { "review-base": "abc1234" }, cwd: CWD, agents, evidence });
  assert.deepEqual(core(got), { families: ["claude"], source: "branch", branch: UNIT, scope: "range" });
  assert.equal(seen[0].base, "abc1234");
  assert.equal(seen[0].branch, UNIT);
  assert.deepEqual(seen[0].runs.map((a) => a.id).sort(), ["rn-claude1", "rn-gemini1"]);
  // Whole branch (no base): Gemini's commit is in scope -> both families.
  const whole = await resolveWriterFamilies({ labels: {}, cwd: CWD, agents, evidence: async () => ({ commits: commits.map((c) => ({ ...c, inScope: true })), activity, range: false }) });
  assert.deepEqual(core(whole), { families: ["claude", "gemini"], source: "branch", branch: UNIT, scope: "branch" });
  // Empty range (base at the tip): no in-scope commit, no write after either run's last commit -> no writer left -> fallback.
  const quiet = { "rn-gemini1": act(T0, T0 + 10 * MIN, [T0 + 4 * MIN]), "rn-claude1": act(T0 + 20 * MIN, T0 + 35 * MIN, [T0 + 25 * MIN]) };
  const empty = await resolveWriterFamilies({
    labels: { "review-base": "HEAD" },
    cwd: CWD,
    agents,
    evidence: async () => ({ commits: commits.map((c) => ({ ...c, inScope: false })), activity: quiet, range: true }),
  });
  assert.deepEqual(core(empty), { families: ["claude", "gemini"], source: "branch", branch: UNIT, scope: "fallback" });
});

test("rn-3420d9683a8e H1: no in-scope non-merge commit -> fallback, even when one run is left (a committer is never dropped)", async () => {
  // Claude wrote and committed c1 (the tip); a cancelled Gemini run ran `npm test` (may-write) and never committed.
  const commits = [commit("c1", T0 + 30 * MIN, { inScope: false })];
  const activity = { "rn-claude1": act(T0 + 20 * MIN, T0 + 31 * MIN, [T0 + 25 * MIN, T0 + 30 * MIN]), "rn-gemini1": act(T0 + 40 * MIN, T0 + 45 * MIN, [T0 + 42 * MIN]) };
  const gem = { ...GEMINI, status: "closed" };
  const r = writerRunsByEvidence([CLAUDE, gem], { commits, activity });
  assert.equal(r.fallback, true);
  assert.deepEqual(ids(r), ["rn-claude1", "rn-gemini1"]);
  // Only a merge in scope: nothing explains the scope either.
  const m = writerRunsByEvidence([CLAUDE, gem], { commits: [commit("m1", T0 + 44 * MIN, { merge: true }), ...commits], activity });
  assert.equal(m.fallback, true);
  const got = await resolveWriterFamilies({ labels: { "review-base": "HEAD" }, cwd: CWD, agents: [CLAUDE, gem], evidence: async () => ({ commits, activity, range: true }) });
  assert.deepEqual([got.families, got.source, got.branch, got.scope], [["claude", "gemini"], "branch", UNIT, "fallback"]);
});

test("a loader that throws or returns null keeps every candidate (scope=fallback); no candidates = loader not called", async () => {
  const agents = [CLAUDE, { ...GEMINI, status: "closed" }];
  for (const evidence of [async () => null, async () => { throw new Error("git down"); }, () => { throw new Error("sync"); }]) {
    const got = await resolveWriterFamilies({ labels: {}, cwd: CWD, agents, evidence });
    assert.deepEqual(core(got), { families: ["claude", "gemini"], source: "branch", branch: UNIT, scope: "fallback" });
  }
  let called = 0;
  const none = await resolveWriterFamilies({ labels: {}, cwd: CWD, agents: [], evidence: async () => (called++, null) });
  assert.equal(called, 0);
  assert.deepEqual(core(none), { families: [], source: "unknown", branch: UNIT });
});

test("security: a forged writer label cannot remove an evidence family; a range label cannot drop an in-range writer", async () => {
  const activity = { "rn-gemini1": act(T0, T0 + 10 * MIN, []), "rn-claude1": act(T0 + 20 * MIN, T0 + 35 * MIN, []) };
  const evidence = async () => ({ commits: [commit("c1", T0 + 30 * MIN)], activity, range: false });
  for (const key of ["writer", "writer-family", "writerFamily", "vs.writer-family"]) {
    const got = await resolveWriterFamilies({ labels: { [key]: "gemini" }, cwd: CWD, agents: [CLAUDE, GEMINI], evidence });
    assert.deepEqual(got.families, ["claude", "gemini"], key); // claude stays; the label only adds gemini
    assert.equal(got.source, "label+branch");
  }
  // A range label whose range still holds Claude's commit keeps Claude, whatever base the caller names.
  const ranged = await resolveWriterFamilies({ labels: { "review-range": "deadbeef..ffff" }, cwd: CWD, agents: [CLAUDE, GEMINI], evidence: async () => ({ commits: [commit("c1", T0 + 30 * MIN)], activity, range: true }) });
  assert.deepEqual(ranged.families, ["claude"]);
});

test("reviewRangeBaseOf: base of a review-base / review-range label; unsafe revisions rejected", () => {
  assert.equal(reviewRangeBaseOf({ "review-base": "c0b6c2a" }), "c0b6c2a");
  assert.equal(reviewRangeBaseOf({ reviewBase: "origin/master~2" }), "origin/master~2");
  assert.equal(reviewRangeBaseOf({ "review-range": "abc123..def456" }), "abc123");
  assert.equal(reviewRangeBaseOf({ reviewRange: " v1.2.3 .. HEAD" }), "v1.2.3");
  for (const bad of ["--output=/x", "-x", "a b", "$(rm -rf x)", "a;b", "", "..tip"]) assert.equal(reviewRangeBaseOf({ "review-base": bad }), "", bad);
  assert.equal(reviewRangeBaseOf({}), "");
  assert.equal(reviewRangeBaseOf(undefined), "");
});

// ---- shell + tool-call classifiers

test("shellMayWrite: read-only commands are not writes", () => {
  for (const cmd of [
    "git status --short",
    "cd /w/unit || exit 1; pwd; git log --oneline -5 | head -20",
    "grep -rn foo src 2>/dev/null | head -50",
    "ls -la > /dev/null 2>&1",
    "cat a.txt >&2",
    "timeout 30 git diff HEAD~1 --stat",
    "git branch -a --contains abc",
    "vs who lead && vs log --since-me",
  ]) {
    assert.equal(shellMayWrite(cmd), false, cmd);
  }
});

test("shellMayWrite: writes, unknown programs, substitutions, heredocs and unbalanced quotes may write", () => {
  for (const cmd of [
    "echo x > file.txt",
    "echo x >> src/a.ts",
    "rm -rf build",
    "git add -A && git commit -m wip",
    "git checkout -- file",
    "git stash push -m x",
    "git branch newbranch",
    "sed -i 's/a/b/' file",
    "cat <<'EOF' > f.txt\nhi\nEOF",
    "echo $(touch x)",
    "echo `touch x`",
    "echo \"$(rm x)\"",
    "npm test",
    "pnpm -r test",
    "godot-4.7.2 --headless --script t.gd",
    "find . -name '*.tmp' -delete",
    "find . -exec rm {} ;",
    "python3 script.py",
    "python3 -c 'open(\"f\",\"w\").write(\"x\")'",
    "awk '{print > \"out\"}' x",
    "sort -o out.txt in.txt",
    "tee out.txt",
    "cp a b",
    "vs worktree sweep --apply",
    "vs slot run -- npm test",
    "do rm x",
    "echo 'unterminated",
    "ls &> listing.txt",
    "git log --output=log.txt",
  ]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
});

test("rn-3420d9683a8e H3: process substitution, `..` in a scratch redirect and a bare `<` may write", () => {
  for (const cmd of [
    "cat <(rm -rf src)",
    "diff <(git show HEAD:a) <(touch b)",
    "cat < <(rm x)",
    "tee >(cat) < a",
    "echo x >(rm y)",
    "echo x > /tmp/../home/u/.vibesquad/worktrees/VibeSquad/unit/file.js",
    "echo x > /tmp/..",
    "echo x >> ~/.cache/../projects/x/a.ts",
    "echo x > $HOME/.cache/sb/../../projects/a",
    "echo x > /home/u/.cache/..",
    "cat < ; rm x",
  ]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
  for (const cmd of ["cat < in.txt | wc -l"]) {
    assert.equal(shellMayWrite(cmd), false, cmd);
  }
});

test("rn-3420d9683a8e M4: sed / awk are read-only only with known-safe options and scripts", () => {
  for (const cmd of [
    "sed 's/.*/rm foo/e' f",
    "sed 'wout.txt' f",
    "sed -n '1w out' f",
    "sed 's/a/b/w out' f",
    "sed 's/a/b/gw out' f",
    "sed '1e touch x' f",
    "sed -f script.sed f",
    "sed --file=x.sed f",
    "sed -ni 'p' f",
    "sed -s -i.bak 's/a/b/' f",
    "sed --in-place=.bak 's/a/b/' f",
    "sed 's/a/b' f",
    "sed -n '/x/{w out' f",
    "sed '1a\\' f",
    "sed",
    "gawk -i inplace '{print}' f",
    "awk -f script.awk f",
    "awk --include=x '1' f",
    "awk '{print | \"sh\"}' f",
    "awk '{print | cmd}' f",
    "awk '@load \"inplace\"; {print}' f",
    "awk -o out.awk '1' f",
    "awk -d '1' f",
    "awk -p '1' f",
    "awk '{system(\"rm x\")}' f",
    "awk '{print > \"out\"}' f",
    "awk",
    // rn-80f82116e662 M2: any `|` in an awk program may write (this one is only `||`: over-counted, the safe side).
    "awk -vn=3 -F, 'a || b {print}' f",
  ]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
  // rn-8226a3cc77fe H1: sed is never read-only now.
  for (const cmd of [
    "sed -n 1,40p server/x.mjs",
    "sed -n '/window/p' f",
    "sed -E 's/(a|b)/x/g' f",
    "sed '$!N;P;D' f",
  ]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
});

// ---- rn-80f82116e662: the shell classifier is an allowlist. A call is read-only only when every segment is a known program
// (bare name) with known-safe options and plain literal words; anything else may write. Reviewer attack strings verbatim.

test("rn-80f82116e662 H1: wrapper flags cannot smuggle a command past the classifier; path-qualified programs may write", () => {
  for (const cmd of [
    "env -u cat rm -rf foo",
    "env -u cat node -e \"require('fs').writeFileSync('x', 'y')\"",
    "env -u echo rm -rf foo",
    "env -C ls rm -rf foo",
    "env -u cat echo PWNED",
    "env --unset cat rm -rf foo",
    "env -i cat a",
    "env FOO=1 git rev-parse HEAD", // an assignment (GIT_EXTERNAL_DIFF=..., PAGER=...) can run anything
    "GIT_EXTERNAL_DIFF='touch x' git diff",
    "timeout -k 1 5 cat a",
    "timeout --signal=KILL 5 cat a",
    "timeout cat rm -rf foo",
    "nice -n 5 cat a",
    "nohup cat a",
    "command -p rm -rf foo",
    "time -p cat a",
    "./cat a",
    "/tmp/x/cat a",
    "~/bin/git status",
  ]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
  for (const cmd of ["timeout 30 cat a", "timeout 1.5m git status", "timeout 5 timeout 1 git log"]) {
    assert.equal(shellMayWrite(cmd), false, cmd);
  }
});

test("rn-80f82116e662 H2: a scratch redirect target must be fully literal; any expansion or assignment may write", () => {
  for (const cmd of [
    "X=..; echo evil > /tmp/$X/home/u/.vibesquad/worktrees/VibeSquad/unit/file.js",
    "X=../..; echo evil > ~/.cache/$X/projects/VibeSquad/file.js",
    "HOME=/home/u/.vibesquad/worktrees/VibeSquad/unit; echo evil > $HOME/.cache/foo",
    "export HOME=/w/unit; echo evil > ~/.cache/foo",
    "echo evil > /tmp/${X}/file.js",
    "echo evil > ~/.cache/${X}/file.js",
    "echo evil > $HOME/.cache/foo",
    "echo evil > ${HOME}/.cache/foo",
    "echo evil > \"~/.cache/x\"", // quoted ~ is a literal dir named ~ in the cwd
    "echo evil > '~/.cache/x'",
    "echo evil > /tmp/*/file.js",
    "echo evil > /tmp/a?/file.js",
    "echo evil > /tmp/{a,b}",
    "echo evil >&file.js", // >&word with a non-number word writes stdout+stderr to the file
    "echo evil >&/w/unit/file.js",
    "echo $X",
    "echo \"$X\"",
    "echo $'a'",
    "cat *.ts",
    "cat a?.ts",
    "cat [ab].ts",
    "cat {a,b}.ts",
    "cat !(x)",
    "cat +(x)",
    "for f in *.ts; do grep -c x \"$f\"; done",
  ]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
  for (const cmd of [
    "echo '$X *.ts {a,b}' > /dev/null",
    "echo \"a * b\" 2>&1 >&2",
    "ls 2>&- 1>&2",
  ]) {
    assert.equal(shellMayWrite(cmd), false, cmd);
  }
});

test("rn-80f82116e662 M1: python / python3 (and every other interpreter) may write; no code blocklist", () => {
  for (const cmd of [
    "python3 -c \"op = open; f = op('file.js', 'w'); print('evil', file=f)\"",
    "python3 -c \"import importlib; importlib.import_module('o'+'s').popen('touch x')\"",
    "python3 -c 'print(1+1)'",
    "python -c 'print(1)'",
    "node -e 'console.log(1)'",
    "node --test test/a.test.mjs",
    "npm test",
    "npx tsc -p tsconfig.server.json --noEmit",
    "perl -e 'print 1'",
    "bash -c 'cat a'",
    "sh -c 'cat a'",
    "eval cat a",
    "source x.sh",
    ". x.sh",
    "xargs cat < list.txt",
  ]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
});

test("rn-80f82116e662 M2: awk `>` in a string, git -c / --config-env / difftool, xxd outfiles and other option writes", () => {
  for (const cmd of [
    "awk 'BEGIN { print \"}\" > \"evil.txt\" }'",
    "awk 'BEGIN { print \";\" > \"evil.txt\" }'",
    "awk 'BEGIN { printf \"x\" >> \"evil.txt\" }'",
    "awk 'BEGIN { getline x < \"f\" }'",
    "git -c core.fsmonitor=\"touch evil\" status",
    "git -c diff.external=\"sh -c 'touch x'\" diff",
    "git -c diff.tool=x -c difftool.x.cmd=\"touch y\" difftool -y",
    "git difftool -y",
    "git --config-env=core.pager=X log",
    "git --exec-path=/tmp/x status",
    "git grep -O'touch x' foo",
    "git grep --open-files-in-pager=touch foo",
    "git log --outp=x.txt",
    "git log --output x.txt",
    "git fetch --upload-pack='touch x' .",
    "git fetch origin master:master",
    "git config --get core.pager --add x y",
    "echo 6869 | xxd -r -p - evil.txt",
    "xxd a.bin",
    "rg --pre ./evil.sh x",
    "rg --pre=./evil.sh x",
    "tree -o out.txt",
    "tree -fo out.txt",
    "file -C -m x",
    "sort --compress-program=sh f",
    "sort -o out f",
    "sort -ro out f",
    "uniq in out",
    "find . -fprint out",
    "find . -newerXY x",
    "less -o log f",
  ]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
  for (const cmd of [
    "git log -p --stat --since=2.weeks -- server",
  ]) {
    assert.equal(shellMayWrite(cmd), false, cmd);
  }
});

test("rn-80f82116e662 M3: a shell call with a missing, empty or truncated command may write", () => {
  const cwd = "/home/u/.vibesquad/worktrees/VibeSquad/unit-x";
  for (const v of ["", "   ", "\n", undefined, null, 42]) assert.equal(shellMayWrite(v), true, JSON.stringify(v));
  const claude = (name, input) => ({ type: "tool", phase: "call", name, ...(input === undefined ? {} : { input }) });
  for (const name of ["Bash", "bash", "PowerShell"]) {
    assert.equal(toolCallMayWrite(claude(name), cwd), true, `${name} no input`);
    assert.equal(toolCallMayWrite(claude(name, {}), cwd), true, `${name} no command`);
    assert.equal(toolCallMayWrite(claude(name, { command: "" }), cwd), true, `${name} empty`);
    assert.equal(toolCallMayWrite(claude(name, { command: "  " }), cwd), true, `${name} blank`);
  }
  const acp = (extra) => ({ type: "tool", phase: "call", kind: "execute", name: "git log", ...extra });
  assert.equal(toolCallMayWrite(acp({}), cwd), true, "execute with no command (the title is not the command)");
  assert.equal(toolCallMayWrite(acp({ command: "" }), cwd), true);
  assert.equal(toolCallMayWrite(acp({ command: " " }), cwd), true);
  // The ACP adapter keeps the first 512 chars (runner/adapters/acp.mjs): a command at the cap may hide its tail.
  assert.equal(toolCallMayWrite(acp({ command: `git log ${"a".repeat(504)}` }), cwd), true);
  assert.equal(toolCallMayWrite(acp({ command: "git log --oneline" }), cwd), false);
});

test("rn-80f82116e662 L2: a corrupt runner-log line, or a tool call with no valid time, reads as no log (null: the run counts)", () => {
  const head = JSON.stringify({ ts: T0, type: "created", cwd: "/w/unit-x" });
  const done = JSON.stringify({ ts: T0 + 1000, type: "turn_done" });
  assert.deepEqual(runActivityFromLog(`${head}\n${done}\n`), { startMs: T0, endMs: T0 + 1000, writeMs: [], effectMs: [], cwd: "/w/unit-x" });
  assert.equal(runActivityFromLog(`${head}\nnot json\n${done}`), null);
  assert.equal(runActivityFromLog(`${head}\n{"ts":${T0 + 500},"type":"tool","phase":"call","name":"Ed`), null);
  assert.equal(runActivityFromLog(`${head}\n${JSON.stringify({ ts: "bad", type: "tool", phase: "call", name: "Edit" })}\n${done}`), null);
  assert.equal(runActivityFromLog(`${head}\n${JSON.stringify({ type: "tool", phase: "call", name: "Edit" })}\n${done}`), null);
  // A read-only call or a non-tool event without a time is not a lost write.
  assert.deepEqual(runActivityFromLog(`${head}\n${JSON.stringify({ ts: "bad", type: "tool", phase: "call", name: "Read" })}\n${done}`), { startMs: T0, endMs: T0 + 1000, writeMs: [], effectMs: [], cwd: "/w/unit-x" });
  assert.deepEqual(runActivityFromLog(`${head}\n${JSON.stringify({ type: "output", text: "x" })}\n${done}\n\n`), { startMs: T0, endMs: T0 + 1000, writeMs: [], effectMs: [], cwd: "/w/unit-x" });
});

// ---- rn-8226a3cc77fe: the read-only surface shrinks to programs whose arguments cannot write or run anything. Reviewer
// attack strings verbatim.

test("rn-8226a3cc77fe H1: sed is never read-only (a bracket expression desynced the script parser: s///e, s///w)", () => {
  for (const cmd of [
    "echo \"touch evil.txt #\" | sed 's/[#/]/;b /e'",
    "echo \"evil#\" | sed 's/[#/]/;b /w evil.txt'",
    "sed -n 1,40p server/x.mjs",
    "git log | sed 's/^/  /' | head",
  ]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
});

test("rn-8226a3cc77fe H2: uniq is never read-only (`uniq - out` writes out)", () => {
  for (const cmd of ["echo evil | uniq - evil.txt", "uniq -- in out", "sort -rn f | uniq -c"]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
});

test("rn-8226a3cc77fe M2: printf is never read-only (`printf -v PATH|HOME` mutates the env)", () => {
  for (const cmd of [
    "printf -v PATH /tmp/bin:/usr/bin:/bin; cat",
    "printf -v HOME /path/to/worktree; echo evil > ~/.cache/f.js",
    "printf '%s\\n' a",
  ]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
});

test("rn-8226a3cc77fe M1: only /dev/null|stdout|stderr are safe redirect targets; file tools under /tmp or ~/.cache may write", () => {
  for (const cmd of [
    "echo evil > /tmp/x/f.js", // /tmp/x -> <worktree>: a symlinked scratch dir
    "echo probe > /tmp/sb-x/out.txt",
    "echo probe > ~/.cache/sb-x/out.txt",
    "echo probe >> /home/u/.cache/sb-x/out.txt",
    "echo x > /tmp/a..b.txt",
    "ls &> /tmp/listing.txt",
    "echo x > /dev/fd/3",
    "echo x > /dev/nullx",
  ]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
  for (const cmd of ["ls > /dev/null 2>&1", "cat a >/dev/stderr", "git status 2>/dev/null >/dev/stdout", "ls &>/dev/null"]) {
    assert.equal(shellMayWrite(cmd), false, cmd);
  }
  const cwd = "/home/u/.vibesquad/worktrees/VibeSquad/unit-x";
  const claude = (name, input = {}) => ({ type: "tool", phase: "call", name, input });
  for (const p of [
    "/tmp/x/f.js",
    "/tmp",
    "/var/tmp/x/f.js",
    "/dev/shm/x/f.js",
    "/home/u/.cache/sb-1/probe.mjs",
    "/home/u/.cache",
    "/root/.cache/x",
    "/tmp/../tmp/x/f.js",
    "../../../../../../tmp/x/f.js",
  ]) {
    assert.equal(toolCallMayWrite(claude("Write", { file_path: p }), cwd), true, p);
    assert.equal(toolCallMayWrite({ type: "tool", phase: "call", kind: "edit", name: `File ${p}` }, cwd), true, `acp ${p}`);
  }
  for (const p of ["/home/u/.gemini/antigravity-cli/brain/x/scratch/probe.gd", "/home/u/tmp/x.md", "/home/u/.cachex/a"]) {
    assert.equal(toolCallMayWrite(claude("Write", { file_path: p }), cwd), false, p);
  }
});

test("idea-2385: win32 paths are normalized before the scratch check; forms that cannot be placed fail closed", () => {
  const w = path.win32;
  const cwd = "C:\\Users\\u\\.vibesquad\\worktrees\\VibeSquad\\unit-x";
  const outside = (t, c = cwd) => pathOutsideCwd(t, c, w);
  // Scratch dirs (a .cache junction may point into the worktree): never "outside", whatever the separators, drive or case.
  for (const t of [
    "C:\\Users\\u\\.cache\\sb-1\\probe.mjs",
    "c:\\users\\u\\.CACHE\\sb-1\\probe.mjs",
    "C:/Users/u/.cache/sb-1/probe.mjs",
    "C:\\Users/u\\.cache/sb-1\\probe.mjs",
    "C:\\Users\\u\\.cache",
    "D:\\.cache\\x\\a.ts",
    "C:\\Users\\u\\AppData\\Local\\Temp\\x\\f.js",
    "C:\\Windows\\Temp\\x\\f.js",
    "C:\\tmp\\x\\f.js",
    "/tmp/x/f.js", // POSIX form: C:\tmp\x\f.js on Windows
    "/home/u/.cache/sb-1/probe.mjs",
    "..\\..\\..\\..\\.cache\\sb-1\\a.ts",
    "../../../../.cache/sb-1/a.ts",
  ]) {
    assert.equal(outside(t), false, t);
  }
  // Inside the cwd (any spelling path.win32 can place): not outside.
  for (const t of [`${cwd}\\src\\a.ts`, "C:/Users/u/.vibesquad/worktrees/VibeSquad/unit-x/src/a.ts", "c:\\USERS\\U\\.vibesquad\\worktrees\\vibesquad\\UNIT-X\\a.ts", "src\\a.ts"]) {
    assert.equal(outside(t), false, t);
  }
  // Fail closed: spellings that may alias the cwd are never judged outside.
  for (const t of [
    "\\\\?\\C:\\Users\\u\\.vibesquad\\worktrees\\VibeSquad\\unit-x\\a.ts",
    "\\\\.\\C:\\Users\\u\\.vibesquad\\worktrees\\VibeSquad\\unit-x\\a.ts",
    "\\\\localhost\\C$\\Users\\u\\.vibesquad\\worktrees\\VibeSquad\\unit-x\\a.ts",
    "//localhost/C$/Users/u/x.ts",
    "C:\\Users\\u\\.vibesq~1\\worktr~1\\VibeSquad\\unit-x\\a.ts",
    "C:\\Users\\u\\.vibesquad\\worktrees\\VibeSquad\\unit-x.\\a.ts",
    "C:\\Users\\u\\.vibesquad\\worktrees\\VibeSquad\\unit-x \\a.ts",
    "C:\\Users\\u\\.vibesquad\\worktrees\\VibeSquad\\unit-x::$INDEX_ALLOCATION\\a.ts",
  ]) {
    assert.equal(outside(t), false, t);
  }
  assert.equal(outside(`${cwd}\\a.ts`, "\\\\?\\C:\\w\\unit-x"), false); // an unplaceable cwd: cannot tell
  // Still provably outside: another worktree, the agy brain dir, a .cachex lookalike, another drive.
  for (const t of [
    "C:\\Users\\u\\.vibesquad\\worktrees\\VibeSquad\\unit-y\\a.ts",
    "..\\unit-y\\a.ts",
    "../unit-y/a.ts",
    "C:/Users/u/.gemini/antigravity-cli/brain/x/scratch/probe.gd",
    "C:\\Users\\u\\.cachex\\a",
    "C:\\Users\\u\\tmp\\x.md",
    "D:\\other\\a.ts",
  ]) {
    assert.equal(outside(t), true, t);
  }
  // rn-dd18749cdafb M1: Git Bash / Cygwin / WSL drive paths are C:\... to their writer (path.win32 alone reads C:\c\...).
  for (const t of [
    "/c/Users/u/.vibesquad/worktrees/VibeSquad/unit-x/a.ts",
    "/C/Users/U/.vibesquad/worktrees/vibesquad/UNIT-X/a.ts",
    "/cygdrive/c/Users/u/.vibesquad/worktrees/VibeSquad/unit-x/a.ts",
    "/mnt/c/Users/u/.vibesquad/worktrees/VibeSquad/unit-x/a.ts",
    "/MNT/C/Users/u/.vibesquad/worktrees/VibeSquad/unit-x/src/a.ts",
    "\\c\\Users\\u\\.vibesquad\\worktrees\\VibeSquad\\unit-x\\a.ts",
    "/c/Users/u\\.vibesquad/worktrees\\VibeSquad/unit-x/a.ts",
    "/c/Users/u/.cache/sb-1/a.ts", // scratch under the mapped drive
    "/mnt/c/Users/u/.vibesquad/worktrees/VibeSquad/unit-x~1/a.ts", // unplaceable under the mapped drive
    // Any other rooted path without a drive: a native tool, Git Bash and WSL each place it elsewhere -> fail closed.
    "/home/u/x.ts",
    "\\Users\\u\\.vibesquad\\worktrees\\VibeSquad\\unit-x\\a.ts",
    "/mnt",
    "/cygdrive",
  ]) {
    assert.equal(outside(t), false, t);
  }
  for (const t of ["/c/Windows/x", "/mnt/c/Users/u/.vibesquad/worktrees/VibeSquad/unit-y/a.ts", "/cygdrive/d/x/a.ts", "/d/x/a.ts"]) {
    assert.equal(outside(t), true, t);
  }
  // Two plain driveless paths share the current drive.
  assert.equal(outside("/home/u/.gemini/brain/x.gd", "/home/u/.vibesquad/worktrees/VibeSquad/unit-x"), true);
  assert.equal(outside("/home/u/.vibesquad/worktrees/VibeSquad/unit-x/a.ts", "/home/u/.vibesquad/worktrees/VibeSquad/unit-x"), false);
  // POSIX rules unchanged on a POSIX host.
  const pc = "/home/u/.vibesquad/worktrees/VibeSquad/unit-x";
  assert.equal(pathOutsideCwd("/home/u/.cache/sb-1/a.ts", pc, path.posix), false);
  assert.equal(pathOutsideCwd("/tmp/x/f.js", pc, path.posix), false);
  assert.equal(pathOutsideCwd("/home/u/.gemini/brain/x.gd", pc, path.posix), true);
  assert.equal(pathOutsideCwd("/home/u/.cachex/a", pc, path.posix), true);
});

for (const [cwd, target] of [
  ["\\wt\\repo", "C:\\wt\\repo\\a.js"],
  ["\\wt\\repo", "/c/wt/repo/a.js"],
  ["\\wt\\repo", "/mnt/c/wt/repo/a.js"],
  ["\\wt\\repo", "/cygdrive/c/wt/repo/a.js"],
  ["/wt/repo", "/c/wt/repo/a.js"],
  ["/wt/repo", "C:\\wt\\repo\\a.js"],
  ["/c/wt/repo", "C:\\wt\\repo\\a.js"],
  ["/c/wt/repo", "/mnt/c/wt/repo/a.js"],
  ["/c/wt/repo", "/wt/repo/a.js"], // Only the cwd has a shell drive.
  ["/./mnt//c/wt/repo", "/other/a.js"],
  ["/wt/repo", "/./cygdrive//x/other/a.js"],
  ["/wt/repo", "..\\other\\a.js"],
  ["/wt/../repo", "/other/a.js"],
  // H1: a climb can remove a shell drive or expose one after resolution.
  ["\\wt\\repo", "/c/../c/wt/repo/a.js"],
  ["/wt/repo", "/x/../c/wt/repo/a.js"],
  ["/wt/repo", "/mnt/c/../c/wt/repo/a.js"],
  ["/wt/repo", "/cygdrive/x/../c/wt/repo/a.js"],
  ["/wt/repo", "/c/a/../../c/wt/repo/a.js"],
  ["/x/../c/wt/repo", "/wt/repo/a.js"],
  ["/c/../c/wt/repo", "\\wt\\repo\\a.js"],
  ["/mnt/x/../c/wt/repo", "/wt/repo/a.js"],
  ["/wt/repo", "../../c/wt/repo/a.js"],
  ["/wt/repo", "../../../mnt/c/wt/repo/a.js"],
  // M1: resolve can collapse incomplete UNC or device roots to one separator.
  ["\\\\wt", "/other/a.js"],
  ["//?/", "/other/a.js"],
  ["/wt/repo", "\\\\other"],
  ["/wt/repo", "///other/a.js"],
]) {
  test("idea-2455: win32 fails closed for driveless cwd " + cwd + " and target " + target, () => {
    assert.equal(pathOutsideCwd(target, cwd, path.win32), false);
  });
}

test("idea-2455: win32 checks normalized shell drives and fails closed on climbs out of a drive", () => {
  const outside = (target) => pathOutsideCwd(target, "C:\\wt\\repo", path.win32);
  const ambiguousOrInside = [
    "/c/../c/wt/repo/a.js",
    "/x/../c/wt/repo/a.js",
    "///c/wt/repo/a.js",
    "\\x\\..\\c\\wt\\repo\\a.js",
    "\\\\/C\\Wt/rEpO\\a.js",
    "/cygdrive/c/../c/wt/repo/a.js",
    "/x/../mnt/c/./wt/repo",
    "////MnT/C/./wT/REPO/a.js",
    "/c/one/two/../../../c/wt/repo/a.js",
    "/c/../../other/a.js", // past the POSIX root
    "/c/../c/other/a.js", // same normalized drive, but crossed its root
    "/mnt/c/../d/other/a.js",
    "/d/./one/../../other/a.js",
    "///x/../c/other/a.js",
    "///home/u/a.js", // no shell drive
  ];
  assert.deepEqual(ambiguousOrInside.filter(outside), []);
  for (const target of [
    "/c/other/a.js",
    "D:\\x",
    "/mnt/c/./wt/repo-other",
    "/c/one/two/../../other/a.js",
    "///c/other/a.js",
  ]) {
    assert.equal(outside(target), true, target);
  }
});

test("rn-8226a3cc77fe L1: `>&` is an fd dup only before a plain fd number (`>&1-2` writes a file named 1-2)", () => {
  for (const cmd of ["echo dash_evil >&1-2", "echo x >&1x", "echo x >&-1", "echo x >&12-3", "echo x 2>&1-a"]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
  for (const cmd of ["cat a >&2", "ls 2>&1", "ls 2>&-", "ls 1>&2-", "ls 2>&1 | head", "ls 2>&1;pwd", "ls >&2&&pwd"]) {
    assert.equal(shellMayWrite(cmd), false, cmd);
  }
});

test("rn-8226a3cc77fe: the complete read-only program set; every program not on it may write", () => {
  const expected = ["cat", "head", "tail", "wc", "ls", "pwd", "cd", "echo", "true", "false", "exit", "grep", "git", "vs"];
  assert.deepEqual([...READ_ONLY_PROGRAMS].sort(), [...expected].sort());
  assert.ok(Object.isFrozen(READ_ONLY_PROGRAMS));
  // One read-only call per listed program.
  const readOnly = {
    cat: "cat -n a.txt", head: "head -50 a", tail: "tail -n 20 -f a", wc: "wc -l a b", ls: "ls -la src", pwd: "pwd -P",
    cd: "cd /w/unit", echo: "echo -n 'a b'", true: "true x", false: "false", exit: "exit 1", grep: "grep -rn foo src",
    git: "git log --oneline -5", vs: "vs who lead",
  };
  assert.deepEqual(Object.keys(readOnly).sort(), [...expected].sort());
  for (const cmd of Object.values(readOnly)) assert.equal(shellMayWrite(cmd), false, cmd);
  for (const p of expected) {
    assert.equal(shellMayWrite(`/usr/bin/${p} a`), true, `/usr/bin/${p}`);
    assert.equal(shellMayWrite(`./${p} a`), true, `./${p}`);
  }
  // Everything else may write: the programs the earlier rounds parsed, interpreters, builtins that assign or evaluate.
  for (const p of [
    "sed", "awk", "gawk", "mawk", "printf", "uniq", "sort", "find", "xxd", "jq", "rg", "tree", "file", "python", "python3",
    "node", "npm", "npx", "pnpm", "yarn", "bun", "deno", "perl", "ruby", "php", "lua", "bash", "sh", "zsh", "dash", "fish",
    "eval", "source", ".", "exec", "xargs", "env", "nice", "nohup", "command", "builtin", "time", "timeout", "tee", "cp",
    "mv", "rm", "ln", "mkdir", "touch", "chmod", "chown", "dd", "install", "truncate", "patch", "tar", "unzip", "gzip",
    "curl", "wget", "make", "cargo", "go", "godot", "diff", "cmp", "cut", "tr", "stat", "which", "type", "date", "sleep",
    "basename", "dirname", "realpath", "readlink", "du", "df", "nl", "column", "comm", "od", "hexdump", "sha256sum",
    "md5sum", "id", "whoami", "uname", "printenv", "ps", "pgrep", "set", "export", "declare", "local", "readonly", "typeset",
    "read", "mapfile", "let", "unset", "shift", "trap", "alias", "hash", "enable", "ulimit", "umask", "test", "[", "[[",
    "for", "select", "case", "function", "pushd", "popd", "return", "break", "continue", ":", "less", "more", "vim", "code",
    "xdg-open", "ssh", "rsync", "gh", "docker", "kill", "egrep", "fgrep", "X=1",
  ]) {
    assert.ok(!expected.includes(p), p);
    assert.equal(shellMayWrite(`${p} a`), true, p);
  }
});

test("rn-8226a3cc77fe: test / [ / [[ and for evaluate or assign; segments join only by | && || ; (a newline fails closed)", () => {
  for (const cmd of [
    "[ -v 'a[$(touch evil)]' ]", // bash evaluates the subscript: runs touch
    "test -v 'a[$(touch evil)]'",
    "[[ 1 -eq 'a[$(touch evil)]' ]]",
    "[ -f a.txt ] && echo yes",
    "for PATH in /tmp/bin; do cat a; done", // a loop variable is an assignment
    "for f in a.ts b.ts; do grep -c x a.ts; done",
    "select PATH in /tmp/bin; do cat a; done",
    "(cat a)",
    "cat a &",
    "cat a & pwd",
    "cat a |& head",
    "f() { cat a; }",
    "cat !(x)",
    "cat a\nrm b",
    "cat a; X=1",
  ]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
  for (const cmd of [
    "cat a; pwd",
    "cat a && pwd || echo no",
    "git log | head -20; wc -l a",
    "cd /w/unit || exit 1",
    "if grep -q x a; then echo yes; else echo no; fi",
    "while true; do cat a; done",
    "{ cat a; pwd; }",
    "! grep -q x a",
    "cat < in.txt 2>/dev/null | wc -l",
  ]) {
    assert.equal(shellMayWrite(cmd), false, cmd);
  }
});

test("rn-8226a3cc77fe: git has no global flags and a few read-only subcommands; grep and vs take known flags / verbs only", () => {
  for (const cmd of [
    "git -C /w/unit status",
    "git --no-pager log",
    "git -P log",
    "git --git-dir=x log",
    "git -c core.pager=x log",
    "git fetch origin",
    "git help log",
    "git --help",
    "git grep -n foo",
    "git config --get user.name",
    "git stash list",
    "git worktree list",
    "git difftool -y",
    "git st",
    "git",
    "git diff --ext-diff",
    "git diff --ext",
    "git show --textconv HEAD:a",
    "git cat-file --filters HEAD:a",
    "git log --output=x",
    "git log --outp=x",
    "git log -p --textc", // idea-2897 L1: abbreviations of the shared list
    "git cat-file --filt HEAD:a",
    "git branch new",
    "git branch -D x",
    "git branch -- x",
    "git log --oneline -5 -- --output=x", // 1219C-G sol H2: `--` may be an option's value, so every word counts
    "grep --unknown x f",
    "grep -X x f",
    "grep --pre=x f",
    "vs",
    "vs log decision \"x\"",
    "vs log --limit x",
    "vs log --since-me needs-you x",
    "vs send a b",
    "vs spawn --title x",
    "vs slot run -- cat a",
    "vs worktree create x",
    "vs inbox add x",
  ]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
  for (const cmd of [
    "git status --short",
    "git log --oneline -5 -- src/a.ts", // after `--`: a pathspec (an option-shaped one is refused, 1219C-G sol H2)
    "git diff --no-ext-diff --no-textconv --stat HEAD~1",
    "git diff --text HEAD~1", // exact --text (-a), not an abbreviation of --textconv
    "git rev-list --filter=blob:none HEAD", // exact --filter, not --filters
    "git show HEAD:a.ts",
    "git branch",
    "git branch -a --contains abc",
    "git rev-parse --abbrev-ref HEAD",
    "git cat-file -p HEAD",
    "git merge-base HEAD origin/master",
    "git ls-files -- src",
    "git blame -L 1,20 a.ts",
    "git log -p --stat --since=2.weeks -- server",
    "grep -E -A3 -e x -- -file",
    "grep --color=never -c x f",
    "grep -3 x f",
    "grep -m 5 x -",
    "grep -rn --include='*.mjs' foo src",
    "vs who lead --lane bug",
    "vs status rn-x --full",
    "vs verdict rn-x --branch b",
    "vs log --since-me --limit 5 --peek",
    "vs log",
  ]) {
    assert.equal(shellMayWrite(cmd), false, cmd);
  }
});

// ---- rn-d9a4399c6247: the tokenizer knows no comments, so the input fails closed before tokenizing: `#`, a newline or CR,
// a backslash, a quote right before `<` / `>`, or any character outside printable ASCII (tab allowed). Reviewer attack
// strings verbatim.

test("rn-d9a4399c6247 H1: `#`, newline, CR, backslash and non-printable input may write (a comment desynced quotes)", () => {
  for (const cmd of [
    "echo # '\ntouch evil.txt # '",
    "echo # \"\ntouch evil.txt # \"",
    "echo # \\\ntouch evil.txt",
    "echo 'a # b'",
    "echo \"a#b\"",
    "echo a#b",
    "git log --oneline # recent",
    "git status\ngit log",
    "cat a\npwd",
    "cat a\rrm b",
    "cat a\r\npwd",
    "git log \\\n  --oneline",
    "cat a\\ b",
    "echo 'a\\tb'",
    "cat a\u000bb",
    "cat a\u0000",
    "cat a\u00a0b",
    "cat a\u2028rm b",
    "cat \u00e9.txt",
  ]) {
    assert.equal(shellMayWrite(cmd), true, JSON.stringify(cmd));
  }
});

test("rn-d9a4399c6247 L1: a quoted fd number is a word (`git branch '2'>&1` creates branch 2); only unquoted digits are fds", () => {
  for (const cmd of [
    "git branch '2'>&1",
    "git branch \"2\">/dev/null",
    "git branch ''2>&1",
    "git branch 2''>&1",
    "git branch \"\"2>/dev/null",
    "git branch '2'<a",
    "cat 'a'>/dev/null",
  ]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
});

test("rn-d9a4399c6247: common reviewer / tester reads stay read-only", () => {
  for (const cmd of [
    "git log --oneline -20",
    "git diff HEAD~1 --stat",
    "git diff origin/master...HEAD -- server/review-writer.mjs",
    "git show 80d0b6df --stat",
    "git status --short",
    "cat server/review-writer.mjs | head -50",
    "head -n 40 a.txt",
    "tail -20 a.log",
    "grep -n 'shellWords' server/review-writer.mjs | head -50",
    "grep -rn \"foo bar\" src 2>&1 | head -50",
    "git log --oneline 2>&1 | head -50",
    "ls 2>/dev/null",
    "git branch 2>&1",
    "cat a 1>/dev/null 2>&1",
    "cd /w/unit && git log --format='%h %s' -5",
    "git log -3\tHEAD",
  ]) {
    assert.equal(shellMayWrite(cmd), false, cmd);
  }
});

test("toolCallMayWrite: Claude + ACP tool calls; file tools aimed outside the run's cwd are not branch edits", () => {
  const cwd = "/home/u/.vibesquad/worktrees/VibeSquad/unit-x";
  const claude = (name, input = {}) => ({ type: "tool", phase: "call", name, input });
  assert.equal(toolCallMayWrite(claude("Read", { file_path: `${cwd}/a.ts` }), cwd), false);
  assert.equal(toolCallMayWrite(claude("Grep"), cwd), false);
  assert.equal(toolCallMayWrite(claude("Edit", { file_path: `${cwd}/a.ts` }), cwd), true);
  assert.equal(toolCallMayWrite(claude("Write", { file_path: "src/a.ts" }), cwd), true); // relative: inside
  assert.equal(toolCallMayWrite(claude("Write", { file_path: "/home/u/.cache/sb-1/probe.mjs" }), cwd), true); // rn-8226a3cc77fe M1
  assert.equal(toolCallMayWrite(claude("Edit", { file_path: "../other-unit/a.ts" }), cwd), false);
  assert.equal(toolCallMayWrite(claude("Edit", { file_path: `${cwd}/a.ts` }), ""), true); // no cwd: cannot tell
  assert.equal(toolCallMayWrite(claude("Bash", { command: "git status" }), cwd), false);
  assert.equal(toolCallMayWrite(claude("Bash", { command: "git commit -m x" }), cwd), true);
  assert.equal(toolCallMayWrite(claude("Agent", { prompt: "do it" }), cwd), true);
  assert.equal(toolCallMayWrite(claude("SomeNewTool"), cwd), true);
  assert.equal(toolCallMayWrite(claude("mcp__vibesquad__send"), cwd), false);
  assert.equal(toolCallMayWrite(claude("mcp__playwright__browser_snapshot"), cwd), false);
  assert.equal(toolCallMayWrite(claude("mcp__playwright__browser_take_screenshot"), cwd), true);
  const acp = (kind, name, command) => ({ type: "tool", phase: "call", kind, name, ...(command ? { command } : {}) });
  assert.equal(toolCallMayWrite(acp("read", "File a.ts"), cwd), false);
  assert.equal(toolCallMayWrite(acp("search", "grep x"), cwd), false);
  assert.equal(toolCallMayWrite(acp("execute", "git log", "git log --oneline"), cwd), false);
  assert.equal(toolCallMayWrite(acp("execute", "npm test", "npm test"), cwd), true);
  assert.equal(toolCallMayWrite(acp("edit", "File src/a.ts"), cwd), true);
  assert.equal(toolCallMayWrite(acp("edit", "File /home/u/.gemini/antigravity-cli/brain/x/scratch/probe.gd"), cwd), false);
  assert.equal(toolCallMayWrite(acp("delete", "File a.ts"), cwd), true);
  assert.equal(toolCallMayWrite(acp("other", "Run manage_task"), cwd), false);
  assert.equal(toolCallMayWrite(acp("other", "Run update_steps"), cwd), false);
  assert.equal(toolCallMayWrite(acp("other", "Run mcp_vibesquad_status"), cwd), false);
  assert.equal(toolCallMayWrite(acp("other", "Run schedule"), cwd), true);
  assert.equal(toolCallMayWrite(null, cwd), true);
});

test("runActivityFromLog: lifetime from created .. last progress event; may-write call times; no created event = null", () => {
  const cwd = "/w/unit-x";
  const lines = [
    { seq: 1, ts: T0, type: "created", cwd, provider: "claude" },
    { seq: 2, ts: T0 + 1000, type: "status", status: "running" },
    { seq: 3, ts: T0 + 2000, type: "tool", phase: "call", name: "Read", input: { file_path: `${cwd}/a` } },
    { seq: 4, ts: T0 + 3000, type: "tool", phase: "call", name: "Edit", input: { file_path: `${cwd}/a` } },
    { seq: 5, ts: T0 + 3500, type: "tool", phase: "update", status: "completed" },
    { seq: 6, ts: T0 + 4000, type: "tool", phase: "call", name: "Bash", input: { command: "git commit -m x" } },
    { seq: 7, ts: T0 + 5000, type: "turn_done" },
    { seq: 8, ts: T0 + 9 * MIN, type: "archived" }, // bookkeeping: does not extend the lifetime
  ];
  const text = `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
  assert.deepEqual(runActivityFromLog(text), { startMs: T0, endMs: T0 + 5000, writeMs: [T0 + 3000, T0 + 4000], effectMs: [T0 + 3000], cwd });
  assert.equal(runActivityFromLog(lines.slice(1).map((l) => JSON.stringify(l)).join("\n")), null);
  assert.equal(runActivityFromLog(""), null);
  assert.deepEqual(runActivityFromLog(JSON.stringify(lines[0])), { startMs: T0, endMs: T0, writeMs: [], effectMs: [], cwd });
});

// ---- loadWriterEvidence on temp git repos + runner logs

const GIT_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
function git(cwd, args, ms) {
  const env = { ...process.env, ...GIT_ENV };
  if (ms !== undefined) env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = `@${Math.floor(ms / 1000)} +0000`;
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=master", ...args], { cwd, env, encoding: "utf8" }).trim();
}
function commitFile(cwd, name, ms) {
  writeFileSync(join(cwd, name), `${name} ${ms}\n`);
  git(cwd, ["add", name]);
  git(cwd, ["commit", "-q", "-m", name], ms);
  return git(cwd, ["rev-parse", "HEAD"]);
}
function withRepo(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "vs-rw-ev-"));
    const repo = join(dir, "worktrees", UNIT); // a worktree-shaped path: its basename is the branch (worktreeNameOfCwd)
    mkdirSync(repo, { recursive: true });
    try {
      git(repo, ["init", "-q"]);
      const root = commitFile(repo, "root.txt", T0 - 60 * MIN);
      await fn({ dir, repo, root });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

async function tierADiagnostic(repo, agents) {
  const labels = { branch: UNIT };
  const review = await inspectReview(repo, labels);
  let message;
  await assert.rejects(promiseWriters(repo, labels, review, agents), error => {
    message = error.message;
    return message.startsWith("Unexplained Tier A");
  });
  return message;
}

const recordedWriter = (cwd, stakes, time = T0) => ({
  ...CLAUDE, cwd, labels: { ...CLAUDE.labels, stakes },
  createdAt: new Date(time).toISOString(), updatedAt: new Date(time).toISOString(),
});

test("idea-2780: list only unmatched commits and their own Tier A paths", withRepo(async ({ repo }) => {
  git(repo, ["checkout", "-q", "-b", UNIT]);
  const owned = commitFile(repo, "storage.ts", T0);
  const unowned = commitFile(repo, "runner-auth.test.mjs", T0 + 30 * MIN);
  const message = await tierADiagnostic(repo, [recordedWriter(repo, "tierA-security")]);
  assert.ok(message.includes(`${unowned.slice(0, 8)} ("runner-auth.test.mjs") — no writer run recorded`), message);
  assert.doesNotMatch(message, new RegExp(`${owned.slice(0, 8)}|storage\\.ts`));
  assert.match(message, /\nHint: recover the writer run history/);
}));

test("idea-2780: show non-Tier-A branch writer stakes without changing admission", withRepo(async ({ repo }) => {
  git(repo, ["checkout", "-q", "-b", UNIT]);
  const sha = commitFile(repo, "runner-auth.test.mjs", T0 + 30 * MIN);
  const writer = recordedWriter(repo);
  writer.labels["vs.route"] = "stakes=normal tier=mid role=implement";
  const message = await tierADiagnostic(repo, [writer]);
  assert.ok(message.includes(`${sha.slice(0, 8)} ("runner-auth.test.mjs") — no writer run recorded for this commit (recorded branch writers ran at non-Tier-A stakes)`), message);
  assert.match(message, /\nHint: respawn the writer at stakes=tierA-security/);
  const labels = { branch: UNIT };
  const review = await inspectReview(repo, labels);
  assert.deepEqual(await promiseWriters(repo, labels, review, [recordedWriter(repo, "normal", T0 + 30 * MIN)]), ["claude"]);
}));

test("idea-2780: identify an unexplained local base and merge, then honor upstream scope", withRepo(async ({ repo }) => {
  git(repo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
  git(repo, ["checkout", "-q", "-b", "side"]);
  commitFile(repo, "side.txt", T0);
  git(repo, ["checkout", "-q", "master"]);
  const base = commitFile(repo, "runner-auth.test.mjs", T0 + MIN);
  git(repo, ["merge", "-q", "--no-commit", "side"], T0 + 2 * MIN);
  const merge = commitFile(repo, "tokens.ts", T0 + 2 * MIN);
  git(repo, ["checkout", "-q", "-b", UNIT]);
  commitFile(repo, "storage.ts", T0 + 30 * MIN);
  const agents = [recordedWriter(repo, "tierA-security", T0 + 30 * MIN)];
  const message = await tierADiagnostic(repo, agents);
  assert.ok(message.includes(`${merge.slice(0, 8)} (`), message);
  assert.match(message, /"tokens\.ts".*merge commit not on origin/);
  assert.ok(message.includes(`${base.slice(0, 8)} ("runner-auth.test.mjs") — local base commit not on origin`), message);
  assert.match(message, /\nHint: push the intended base or integration to the upstream mainline first/);
  git(repo, ["update-ref", "refs/remotes/origin/master", "master"]);
  const labels = { branch: UNIT };
  assert.deepEqual(await promiseWriters(repo, labels, await inspectReview(repo, labels), agents), ["claude"]);
}));

test("idea-2780: explain missing writer history", withRepo(async ({ repo }) => {
  git(repo, ["checkout", "-q", "-b", UNIT]);
  const sha = commitFile(repo, "storage.ts", T0);
  const message = await tierADiagnostic(repo, []);
  assert.ok(message.includes(`${sha.slice(0, 8)} ("storage.ts") — no writer history at all`), message);
  assert.match(message, /\nHint: recover the writer run history/);
}));

test("idea-2780: cap the unexplained commit list at five", withRepo(async ({ repo }) => {
  git(repo, ["checkout", "-q", "-b", UNIT]);
  const shas = [];
  for (let i = 0; i < 7; i++) shas.push(commitFile(repo, "storage.ts", T0 + i * MIN));
  const message = await tierADiagnostic(repo, []);
  const listed = message.split("\n").slice(1, 6).map(line => line.split(" ")[0]);
  assert.deepEqual(listed, shas.slice(2).reverse().map(sha => sha.slice(0, 8)));
  assert.match(message, /\nand 2 more\nHint: /);
}));

// idea-3392: a lead's batch `merge --no-ff` of reviewed worker branches has no writer run. A clean merge passes and names
// no writer; a merge with an edited tree or a hand-written conflict resolution still needs one.
const span = (cwd, run, from, to) => ({ ...run, cwd, labels: { ...run.labels, stakes: "tierA-security" },
  createdAt: new Date(from).toISOString(), updatedAt: new Date(to).toISOString() });

test("idea-3392: a clean lead batch merge passes; writer families come only from the non-merge commits",
  withRepo(async ({ dir, repo, root }) => {
    git(repo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
    git(repo, ["checkout", "-q", "-b", UNIT]);
    commitFile(repo, "storage.ts", T0);
    const w2 = join(dir, "worktrees", "w2");
    git(repo, ["worktree", "add", "-q", "-b", "w2", w2, root]);
    commitFile(w2, "tokens.ts", T0 + 10 * MIN);
    git(repo, ["merge", "-q", "--no-ff", "--no-edit", "w2"], T0 + 3 * 60 * MIN); // the lead's merge: no run covers it
    const merge = git(repo, ["rev-parse", "HEAD"]);
    assert.equal(await isCleanMerge(repo, merge), true);
    const agents = [span(repo, CLAUDE, T0 - MIN, T0 + MIN), span(w2, GEMINI, T0 + 9 * MIN, T0 + 11 * MIN)];
    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    assert.equal(review.elevated, true);
    assert.deepEqual(await promiseWriters(repo, labels, review, agents), ["claude", "gemini"]);
    // Without the Gemini worker's run its commit is unexplained: the clean merge never stands in for a writer.
    await assert.rejects(promiseWriters(repo, labels, review, agents.slice(0, 1)), error =>
      error.message.startsWith("Unexplained Tier A") && !error.message.includes(merge.slice(0, 8)));
  }),
);

test("idea-3392: a lead merge with an edited tree still needs a writer run", withRepo(async ({ dir, repo, root }) => {
  git(repo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
  git(repo, ["checkout", "-q", "-b", UNIT]);
  commitFile(repo, "storage.ts", T0);
  const w2 = join(dir, "worktrees", "w2");
  git(repo, ["worktree", "add", "-q", "-b", "w2", w2, root]);
  commitFile(w2, "w2.txt", T0 + 10 * MIN);
  git(repo, ["merge", "-q", "--no-ff", "--no-commit", "w2"], T0 + 3 * 60 * MIN);
  const merge = commitFile(repo, "tokens.ts", T0 + 3 * 60 * MIN); // extra file added inside the merge commit
  assert.equal(await isCleanMerge(repo, merge), false);
  const agents = [span(repo, CLAUDE, T0 - MIN, T0 + MIN), span(w2, GEMINI, T0 + 9 * MIN, T0 + 11 * MIN)];
  const message = await tierADiagnostic(repo, agents);
  assert.match(message, new RegExp(`${merge.slice(0, 8)} \\([^)]*"tokens\\.ts"[^)]*\\) — merge commit not on origin`));
}));

test("idea-3392: a hand-resolved conflict merge still needs a writer run", withRepo(async ({ dir, repo, root }) => {
  git(repo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
  git(repo, ["checkout", "-q", "-b", UNIT]);
  commitFile(repo, "storage.ts", T0);
  const w2 = join(dir, "worktrees", "w2");
  git(repo, ["worktree", "add", "-q", "-b", "w2", w2, root]);
  commitFile(w2, "storage.ts", T0 + 10 * MIN); // same file, different content: conflicts
  assert.throws(() => git(repo, ["merge", "-q", "--no-ff", "--no-edit", "w2"], T0 + 3 * 60 * MIN));
  writeFileSync(join(repo, "storage.ts"), "hand-written resolution\n");
  git(repo, ["add", "storage.ts"]);
  git(repo, ["commit", "-q", "--no-edit"], T0 + 3 * 60 * MIN);
  const merge = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await isCleanMerge(repo, merge), false);
  const agents = [span(repo, CLAUDE, T0 - MIN, T0 + MIN), span(w2, GEMINI, T0 + 9 * MIN, T0 + 11 * MIN)];
  const message = await tierADiagnostic(repo, agents);
  assert.ok(message.includes(`${merge.slice(0, 8)} (`), message);
}));

test("idea-3392: isCleanMerge fails closed on git errors, non-merges, octopus merges and bad ids", withRepo(async ({ repo, root }) => {
  git(repo, ["checkout", "-q", "-b", "a"]);
  commitFile(repo, "a.txt", T0);
  git(repo, ["checkout", "-q", "-b", "b", root]);
  commitFile(repo, "b.txt", T0 + MIN);
  git(repo, ["checkout", "-q", "-b", "c", root]);
  commitFile(repo, "c.txt", T0 + 2 * MIN);
  git(repo, ["checkout", "-q", "-b", "d", root]);
  commitFile(repo, "d.txt", T0 + 2 * MIN + 30 * 1000);
  git(repo, ["checkout", "-q", "a"]);
  git(repo, ["merge", "-q", "--no-ff", "--no-edit", "b"], T0 + 3 * MIN);
  const merge = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await isCleanMerge(repo, merge), true);
  assert.equal(await isCleanMerge(repo, git(repo, ["rev-parse", "HEAD^1"])), false); // not a merge
  // idea-3423: merge two unmerged branches (c and d) into a so git creates a real 3-parent octopus merge (never skips).
  git(repo, ["merge", "-q", "--no-ff", "--no-edit", "c", "d"], T0 + 4 * MIN);
  const parents = git(repo, ["rev-list", "--parents", "-n", "1", "HEAD"]).split(" ");
  assert.equal(parents.length, 4, `expected 3-parent octopus merge, got ${parents.length - 1} parents`);
  assert.equal(await isCleanMerge(repo, parents[0]), false);
  assert.equal(await isCleanMerge(repo, "HEAD"), false); // only full object ids
  // Any failing git step (null) refuses.
  for (const failing of ["rev-list", "rev-parse", "merge-tree"]) {
    const stub = async (cwd, args) => args[0] === failing ? null : defaultGit(cwd, args);
    assert.equal(await isCleanMerge(repo, merge, stub), false, failing);
  }
  const otherTree = async (cwd, args) => args[0] === "merge-tree" ? `${"0".repeat(40)}\n` : defaultGit(cwd, args);
  assert.equal(await isCleanMerge(repo, merge, otherTree), false);
}));

test("idea-3423: Tier A merge-only range (only a clean merge in scope) fails closed", withRepo(async ({ repo, root }) => {
  // Advance origin/master with a Tier A file on one branch and a clean branch on another,
  // then create a unit branch whose sole commit ahead of origin/master is a clean merge.
  git(repo, ["checkout", "-q", "-b", "side", root]);
  commitFile(repo, "auth.ts", T0);
  git(repo, ["checkout", "-q", "master"]);
  commitFile(repo, "main-only.txt", T0 + MIN);
  const mainTip = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/master", mainTip]);

  git(repo, ["checkout", "-q", "-b", UNIT, mainTip]);
  git(repo, ["merge", "-q", "--no-ff", "--no-edit", "side"], T0 + 2 * MIN);
  const merge = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await isCleanMerge(repo, merge), true);

  // Force a merge-only review.range (only the clean merge commit itself is in range) and confirm promiseWriters refuses.
  const review = {
    elevated: true,
    stakes: "tierA-security",
    base: mainTip,
    tip: merge,
    branch: UNIT,
    range: [`${mainTip}..${merge}`, `^${git(repo, ["rev-parse", "side"])}`],
    matches: [{ path: "auth.ts", capability: "auth" }],
    capabilities: ["auth"],
  };
  await assert.rejects(
    promiseWriters(repo, { branch: UNIT, stakes: "tierA-security" }, review, [span(repo, CLAUDE, T0 - MIN, T0 + 5 * MIN)]),
    /Unexplained Tier A commit or missing writer history/,
  );
}));

test("idea-2652: criss-cross review excludes both upstream parents but requires every unit writer",
  withRepo(async ({ repo, root }) => {
    git(repo, ["checkout", "-q", "-b", "side"]);
    const side = commitFile(repo, "tokens.ts", T0);
    git(repo, ["checkout", "-q", "master"]);
    commitFile(repo, "main.txt", T0 + MIN);
    const main = commitFile(repo, "auth.ts", T0 + 2 * MIN);
    git(repo, ["merge", "-q", "--no-edit", side], T0 + 3 * MIN);
    git(repo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);

    git(repo, ["checkout", "-q", "-b", UNIT, root]);
    commitFile(repo, "unit.txt", T0 + 5 * MIN);
    git(repo, ["merge", "-q", "--no-edit", side], T0 + 6 * MIN);
    git(repo, ["merge", "-q", "--no-commit", main], T0 + 7 * MIN);
    commitFile(repo, "storage.ts", T0 + 7 * MIN); // introduced only in the merge resolution
    const tip = commitFile(repo, "tip.txt", T0 + 8 * MIN);
    const agents = [{ ...CLAUDE, cwd: repo, createdAt: new Date(T0 + 4 * MIN).toISOString(),
      updatedAt: new Date(T0 + 9 * MIN).toISOString() }];
    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    const writers = await promiseWriters(repo, labels, review, agents);
    assert.deepEqual(writers, ["claude"]);
    assert.equal(review.base, main);
    assert.deepEqual(review.matches.map(m => m.path), ["storage.ts"]);
    assert.equal(review.stakes, "tierA-invariant");
    await verifyReview(repo, tip, { ...GEMINI, labels: reviewStamp(review, writers) }, async () => agents);

    commitFile(repo, "unowned.txt", T0 + 15 * MIN);
    const changed = await inspectReview(repo, labels);
    await assert.rejects(promiseWriters(repo, labels, changed, agents), /Unexplained Tier A/);

    // A local integration not on origin/master must not hide the unowned commit.
    git(repo, ["branch", "-f", "master", "HEAD"]);
    commitFile(repo, "owned.txt", T0 + 20 * MIN);
    const later = { ...agents[0], id: "rn-later", createdAt: new Date(T0 + 19 * MIN).toISOString(),
      updatedAt: new Date(T0 + 21 * MIN).toISOString() };
    const local = await inspectReview(repo, labels);
    await assert.rejects(promiseWriters(repo, labels, local, [...agents, later]), /Unexplained Tier A/);
  }),
);

// idea-2834 L1 (Grok rn-373191488017): after a clean catch-up merge the hash gate accepts a review of R for the new tip C;
// the Tier A check must then accept the stamp naming R while still checking stakes and writer evidence on C.
test("idea-2834 L1: Tier A verdict on a covered tip accepts the reviewed commit's stamp; writers are still checked on the tip",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "vs-rw-covered-"));
    const wt = join(dir, "worktrees", "unit-covered");
    mkdirSync(wt, { recursive: true });
    try {
      git(wt, ["init", "-q", "-b", "master"]);
      commitFile(wt, "root.txt", T0 - 60 * MIN);
      git(wt, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
      git(wt, ["checkout", "-q", "-b", "unit-covered"]);
      commitFile(wt, "storage.ts", T0 + 5 * MIN);
      const R = commitFile(wt, "storage.test.mjs", T0 + 6 * MIN);
      const span = { createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0 + 10 * MIN).toISOString() };
      const writer = { ...CLAUDE, cwd: wt, labels: { ...CLAUDE.labels, stakes: "tierA-security" }, ...span };
      const agents = [writer];
      const labels = { branch: "unit-covered" };
      const review = await inspectReview(wt, labels);
      assert.equal(review.elevated, true);
      const reviewer = { ...GEMINI, cwd: wt, labels: reviewStamp(review, await promiseWriters(wt, labels, review, agents)) };
      await verifyReview(wt, R, reviewer, async () => agents); // control: the exact tip

      // Upstream moves; the writer merges it in (a clean catch-up merge C inside its run).
      git(wt, ["checkout", "-q", "-b", "upstream", "master"]);
      commitFile(wt, "up.txt", T0 + 7 * MIN);
      git(wt, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
      git(wt, ["checkout", "-q", "unit-covered"]);
      git(wt, ["merge", "-q", "--no-ff", "--no-edit", "upstream"], T0 + 8 * MIN);
      const C = git(wt, ["rev-parse", "HEAD"]).trim();

      // Before L1: the stamp names R, so the covered tip C refused.
      await assert.rejects(verifyReview(wt, C, reviewer, async () => agents), /full-promise review of this individual tip/);
      await verifyReview(wt, C, reviewer, async () => agents, undefined, { reviewed: R });

      // Fail closed: writer evidence is read on C. idea-3392: the clean catch-up merge itself needs no run (one that ended
      // before it still passes), but a run that ended before its own last commit leaves that commit unexplained ...
      const beforeMerge = [{ ...writer, updatedAt: new Date(T0 + 7 * MIN).toISOString() }];
      await verifyReview(wt, C, reviewer, async () => beforeMerge, undefined, { reviewed: R });
      const tooEarly = [{ ...writer, updatedAt: new Date(T0 + 5 * MIN + 30_000).toISOString() }];
      await assert.rejects(verifyReview(wt, C, reviewer, async () => tooEarly, undefined, { reviewed: R }),
        error => error.message.startsWith("Unexplained Tier A") && error.message.includes(R.slice(0, 8)));
      // ... a `reviewed` that is not an ancestor of the tip, or that the stamp does not name, refuses.
      const up = git(wt, ["rev-parse", "upstream"]).trim();
      git(wt, ["checkout", "-q", "-b", "other", "master"]);
      const stray = commitFile(wt, "stray.txt", T0 + 9 * MIN);
      git(wt, ["checkout", "-q", "unit-covered"]);
      for (const bad of [stray, "", "nothex", up]) {
        await assert.rejects(verifyReview(wt, C, reviewer, async () => agents, undefined, { reviewed: bad }),
          /Tier A requires (?:full-promise review of this individual tip|a verifiable full branch base)/, bad);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

// Replay of Hub34 12-18 (bug-2812): branch bug-2812-r2 lived in worktree bug-2812-lost-verdict, so only that worktree name
// found the writer run. `vs verdict` from the merge worktree refused "no writer history"; --cwd <writer worktree> passed.
test("idea-2834/2817: Tier A verdict finds writers from the reviewed unit in any linked worktree; missing history still refuses",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "vs-rw-lookup-"));
    const writerWt = join(dir, "worktrees", "unit-lost-verdict");
    const mergeWt = join(dir, "worktrees", "unit-merge");
    mkdirSync(writerWt, { recursive: true });
    try {
      git(writerWt, ["init", "-q"]);
      commitFile(writerWt, "root.txt", T0 - 60 * MIN);
      git(writerWt, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
      git(writerWt, ["checkout", "-q", "-b", "unit-r2"]); // branch name != worktree name
      commitFile(writerWt, "storage.ts", T0 + 5 * MIN);
      const tip = commitFile(writerWt, "storage.test.mjs", T0 + 6 * MIN);
      git(writerWt, ["worktree", "add", "-q", "-b", "unit-merge", mergeWt, "origin/master"]);
      git(mergeWt, ["merge", "-q", "--no-ff", "--no-edit", "unit-r2"], T0 + 20 * MIN);

      const span = { createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0 + 10 * MIN).toISOString() };
      const writer = { ...CLAUDE, cwd: writerWt, labels: { ...CLAUDE.labels, stakes: "tierA-security" }, ...span };
      const agents = [writer];
      const labels = { branch: "unit-r2" };
      const review = await inspectReview(writerWt, labels); // admission ran in the writer worktree
      assert.equal(review.elevated, true);
      const writers = await promiseWriters(writerWt, labels, review, agents);
      assert.deepEqual(writers, ["claude"]);
      const reviewer = { ...GEMINI, cwd: writerWt, labels: reviewStamp(review, writers) };
      assert.equal(reviewer.labels["vs.review-branch"], "unit-r2");

      // Same verdict from the writer worktree, the lead's merge worktree, and the primary checkout of the shared repo.
      for (const cwd of [writerWt, mergeWt]) await verifyReview(cwd, tip, reviewer, async () => agents);
      // idea-2840: the writer is found by its worktree's git branch (unit-r2), not by the caller's worktree name, so a
      // lookup from the merge worktree finds it too (before idea-2840 it refused: the worktree name is not the branch).
      assert.deepEqual(await promiseWriters(mergeWt, reviewer.labels, review, agents), ["claude"]);

      // Fail closed: missing / unexplained history still refuses everywhere.
      const elsewhere = { ...reviewer, cwd: mergeWt };
      const noCwd = { ...reviewer, cwd: undefined };
      const tooEarly = [{ ...writer, updatedAt: new Date(T0 + 5 * MIN + 30_000).toISOString() }];
      for (const cwd of [writerWt, mergeWt]) {
        await verifyReview(cwd, tip, elsewhere, async () => agents); // idea-2840: found by git branch
        // idea-2840: no recorded reviewer cwd still resolves, from the reviewed branch's git state (unit-r2 is checked out
        // in the writer worktree); the caller's cwd never steers it, and the refusals below still hold.
        await verifyReview(cwd, tip, noCwd, async () => agents);
        await assert.rejects(verifyReview(cwd, tip, reviewer, async () => []), /no writer history at all/);
        await assert.rejects(verifyReview(cwd, tip, reviewer, async () => tooEarly), error =>
          error.message.startsWith("Unexplained Tier A") && error.message.includes(tip.slice(0, 8)));
      }
      // A writer run in another repository with the same worktree name never counts (idea-2983: partitioned as otherRepo,
      // never explains this repo's commits -> Unexplained Tier A commit).
      const otherRepo = join(dir, "other", "worktrees", "unit-lost-verdict");
      mkdirSync(otherRepo, { recursive: true });
      git(otherRepo, ["init", "-q"]);
      await assert.rejects(verifyReview(mergeWt, tip, reviewer, async () => [{ ...writer, cwd: otherRepo }]),
        /Unexplained Tier A commit/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("idea-2652: rejecting an upstream credential file in a merge resolution still raises risk",
  withRepo(async ({ repo }) => {
    git(repo, ["checkout", "-q", "-b", "side"]);
    const side = commitFile(repo, "tokens.ts", T0);
    git(repo, ["checkout", "-q", "master"]);
    const main = commitFile(repo, "ordinary.txt", T0 + MIN);
    git(repo, ["merge", "-q", "--no-edit", side], T0 + 2 * MIN);
    git(repo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
    git(repo, ["checkout", "-q", "-b", UNIT, main]);
    git(repo, ["merge", "-q", "--no-edit", "-s", "ours", side], T0 + 3 * MIN);
    const review = await inspectReview(repo, { branch: UNIT });
    assert.equal(review.stakes, "tierA-security");
    assert.deepEqual(review.matches.map(m => m.path), ["tokens.ts"]);
  }),
);

test(
  "loadWriterEvidence: first-parent branch commits fork..tip; back-merged mainline commits left out; merges flagged",
  withRepo(async ({ repo }) => {
    git(repo, ["checkout", "-q", "-b", UNIT]);
    const a = commitFile(repo, "a.txt", T0 + 5 * MIN);
    git(repo, ["checkout", "-q", "master"]);
    const m = commitFile(repo, "main.txt", T0 + 10 * MIN);
    git(repo, ["checkout", "-q", UNIT]);
    git(repo, ["merge", "-q", "--no-edit", "master"], T0 + 15 * MIN);
    const merge = git(repo, ["rev-parse", "HEAD"]);
    const b = commitFile(repo, "b.txt", T0 + 20 * MIN);
    const ev = await loadWriterEvidence({ cwd: repo, branch: UNIT, runs: [] });
    assert.ok(ev);
    assert.equal(ev.range, false);
    assert.deepEqual(ev.commits.map((c) => c.sha), [b, merge, a]);
    assert.ok(!ev.commits.some((c) => c.sha === m), "a back-merged mainline commit is not a branch commit");
    assert.deepEqual(ev.commits.map((c) => c.merge), [false, true, false]);
    assert.deepEqual(ev.commits.map((c) => c.inScope), [true, true, true]);
    assert.equal(ev.commits[0].authorMs, Math.floor((T0 + 20 * MIN) / 1000) * 1000);
    assert.equal(ev.commits[0].commitMs, ev.commits[0].authorMs);
  }),
);

test(
  "loadWriterEvidence: a review base that is an ancestor scopes to base..tip; anything else = whole branch",
  withRepo(async ({ repo, root }) => {
    git(repo, ["checkout", "-q", "-b", UNIT]);
    const a = commitFile(repo, "a.txt", T0 + 5 * MIN);
    const b = commitFile(repo, "b.txt", T0 + 20 * MIN);
    const c = commitFile(repo, "c.txt", T0 + 30 * MIN);
    const scoped = await loadWriterEvidence({ cwd: repo, branch: UNIT, base: a.slice(0, 7), runs: [] });
    assert.equal(scoped.range, true);
    assert.deepEqual(scoped.commits.map((x) => [x.sha, x.inScope]), [[c, true], [b, true], [a, false]]);
    // Base below the fork point (the root): every branch commit in scope, mainline history never added.
    const low = await loadWriterEvidence({ cwd: repo, branch: UNIT, base: root, runs: [] });
    assert.equal(low.range, true);
    assert.deepEqual(low.commits.map((x) => x.inScope), [true, true, true]);
    // Base at the tip (rn-3420d9683a8e H1): an empty range scopes nothing -> whole branch, range=false.
    for (const base of [c, "HEAD", UNIT]) {
      const atTip = await loadWriterEvidence({ cwd: repo, branch: UNIT, base, runs: [] });
      assert.equal(atTip.range, false, base);
      assert.deepEqual(atTip.commits.map((x) => x.inScope), [true, true, true], base);
    }
    // A base..tip list past MAX_BRANCH_COMMITS (truncated by --max-count) or sharing no commit with the branch: whole branch.
    const realGit = async (cwd, args) => {
      try { return git(cwd, args); } catch { return null; }
    };
    const many = Array.from({ length: MAX_BRANCH_COMMITS + 1 }, (_, i) => (i + 1).toString(16).padStart(40, "0")).join("\n");
    const huge = await loadWriterEvidence({
      cwd: repo, branch: UNIT, base: a, runs: [],
      git: async (cwd, args) => (args[0] === "rev-list" && !args.includes("--count") ? `${c}\n${many}` : realGit(cwd, args)),
    });
    assert.equal(huge.range, false);
    assert.deepEqual(huge.commits.map((x) => x.inScope), [true, true, true]);
    const disjoint = await loadWriterEvidence({
      cwd: repo, branch: UNIT, base: a, runs: [],
      git: async (cwd, args) => (args[0] === "rev-list" && !args.includes("--count") ? "f".repeat(40) : realGit(cwd, args)),
    });
    assert.equal(disjoint.range, false);
    assert.deepEqual(disjoint.commits.map((x) => x.inScope), [true, true, true]);
    // Not an ancestor (another branch's commit), unknown, or unsafe: whole branch, range=false.
    git(repo, ["checkout", "-q", "-b", "side", "master"]);
    const side = commitFile(repo, "side.txt", T0 + 40 * MIN);
    for (const base of [side, "nope-no-such-ref", "--all", "a..b"]) {
      const ev = await loadWriterEvidence({ cwd: repo, branch: UNIT, base, runs: [] });
      assert.equal(ev.range, false, base);
      assert.deepEqual(ev.commits.map((x) => x.inScope), [true, true, true], base);
    }
  }),
);

test(
  "loadWriterEvidence: null when it cannot tell (no repo, no branch, no mainline, every mainline holds the tip, too many commits)",
  withRepo(async ({ dir, repo }) => {
    assert.equal(await loadWriterEvidence({ cwd: join(dir, "missing"), branch: UNIT, runs: [] }), null);
    assert.equal(await loadWriterEvidence({ cwd: repo, branch: "no-such-branch", runs: [] }), null);
    assert.equal(await loadWriterEvidence({ cwd: repo, branch: "-bad", runs: [] }), null);
    assert.equal(await loadWriterEvidence({ cwd: "", branch: UNIT, runs: [] }), null);
    git(repo, ["checkout", "-q", "-b", UNIT]);
    commitFile(repo, "a.txt", T0 + 5 * MIN);
    // The mainline already holds the tip (merged / fast-forwarded): no fork point from it -> null, never "0 commits".
    git(repo, ["checkout", "-q", "master"]);
    git(repo, ["merge", "-q", "--ff-only", UNIT]);
    assert.equal(await loadWriterEvidence({ cwd: repo, branch: UNIT, runs: [] }), null);
    // No mainline ref at all.
    git(repo, ["checkout", "-q", UNIT]);
    git(repo, ["branch", "-q", "-D", "master"]);
    assert.equal(await loadWriterEvidence({ cwd: repo, branch: UNIT, runs: [] }), null);
    // A git that fails every call.
    assert.equal(await loadWriterEvidence({ cwd: repo, branch: UNIT, runs: [], git: async () => null }), null);
  }),
);

test(
  "rn-3420d9683a8e H2: a Review cwd in another repo than every candidate run's, or a run cwd gone -> null (every run counts); a linked worktree is fine",
  withRepo(async ({ dir, repo }) => {
    git(repo, ["checkout", "-q", "-b", UNIT]);
    commitFile(repo, "a.txt", T0 + 5 * MIN);
    // A look-alike repo with the same branch name and its own (forged) history.
    const fake = join(dir, "fake", "worktrees", UNIT);
    mkdirSync(fake, { recursive: true });
    git(fake, ["init", "-q"]);
    commitFile(fake, "root.txt", T0 - 60 * MIN);
    git(fake, ["checkout", "-q", "-b", UNIT]);
    commitFile(fake, "forged.txt", T0 + 30 * MIN);
    const runs = [{ id: "rn-claude1", cwd: repo }, { id: "rn-gemini1", cwd: repo }];
    assert.equal(await loadWriterEvidence({ cwd: fake, branch: UNIT, runs }), null);
    // One existing run cwd elsewhere is enough to refuse, even if another matches.
    assert.equal(await loadWriterEvidence({ cwd: repo, branch: UNIT, runs: [{ id: "rn-claude1", cwd: repo }, { id: "rn-gemini1", cwd: fake }] }), null);
    // A run cwd that is not a git repo at all: cannot tell -> null.
    const plain = join(dir, "plain");
    mkdirSync(plain);
    assert.equal(await loadWriterEvidence({ cwd: repo, branch: UNIT, runs: [{ id: "rn-claude1", cwd: plain }] }), null);
    // A run cwd gone from disk (or none): cannot tell -> null, even beside a matching one (a run planted in a look-alike
    // repo must not stand in for real runs whose worktree was swept).
    assert.equal(await loadWriterEvidence({ cwd: repo, branch: UNIT, runs: [{ id: "rn-claude1", cwd: join(dir, "gone") }] }), null);
    assert.equal(await loadWriterEvidence({ cwd: repo, branch: UNIT, runs: [{ id: "rn-claude1", cwd: repo }, { id: "rn-gemini1" }] }), null);
    assert.equal(await loadWriterEvidence({ cwd: fake, branch: UNIT, runs: [{ id: "rn-claude1", cwd: join(dir, "gone") }, { id: "rn-x1", cwd: fake }] }), null);
    // Same repo: the main checkout and a linked worktree share one common dir.
    const linked = join(dir, "wt2", "worktrees", "other-unit");
    git(repo, ["worktree", "add", "-q", "-b", "other-unit", linked, "master"]);
    const ev = await loadWriterEvidence({ cwd: linked, branch: UNIT, runs: [{ id: "rn-claude1", cwd: repo }, { id: "rn-gemini1", cwd: linked }] });
    assert.ok(ev);
    assert.equal(ev.commits.length, 1);
    const sub = join(repo, "sub");
    mkdirSync(sub);
    assert.ok(await loadWriterEvidence({ cwd: sub, branch: UNIT, runs: [{ id: "rn-claude1", cwd: repo }] }));
  }),
);

test(
  "loadWriterEvidence: run activity from runner logs (agents, then agents-archive); missing or bad ids -> null",
  withRepo(async ({ dir, repo }) => {
    git(repo, ["checkout", "-q", "-b", UNIT]);
    commitFile(repo, "a.txt", T0 + 5 * MIN);
    const home = join(dir, "runner");
    mkdirSync(join(home, "agents"), { recursive: true });
    mkdirSync(join(home, "agents-archive"), { recursive: true });
    const log = (cwd, ts) => [{ ts, type: "created", cwd }, { ts: ts + 1000, type: "tool", phase: "call", name: "Edit", input: { file_path: `${cwd}/a.txt` } }, { ts: ts + 2000, type: "turn_done" }].map((l) => JSON.stringify(l)).join("\n");
    writeFileSync(join(home, "agents", "rn-live1.jsonl"), log(repo, T0));
    writeFileSync(join(home, "agents-archive", "rn-old1.jsonl"), log(repo, T0 + MIN));
    const runs = [{ id: "rn-live1", cwd: repo }, { id: "rn-old1", cwd: repo }, { id: "rn-gone1", cwd: repo }, { id: "../etc/passwd", cwd: repo }, { id: "rn-live1", cwd: repo }];
    const ev = await loadWriterEvidence({ cwd: repo, branch: UNIT, runs, home });
    assert.deepEqual(ev.activity["rn-live1"], { startMs: T0, endMs: T0 + 2000, writeMs: [T0 + 1000], effectMs: [T0 + 1000], cwd: repo, touchedRepoRoots: true });
    assert.deepEqual(ev.activity["rn-old1"], { startMs: T0 + MIN, endMs: T0 + MIN + 2000, writeMs: [T0 + MIN + 1000], effectMs: [T0 + MIN + 1000], cwd: repo, touchedRepoRoots: true });
    assert.equal(ev.activity["rn-gone1"], null);
    assert.equal(ev.activity["../etc/passwd"], null);
    assert.equal(await readRunActivity("rn-gone1", { home }), null);
  }),
);

test(
  "rn-3420d9683a8e L6: a runner log over the size cap reads as no log (null: the run counts); mainlines at one sha are judged once",
  withRepo(async ({ dir, repo }) => {
    const home = join(dir, "runner");
    mkdirSync(join(home, "agents"), { recursive: true });
    const lines = [{ ts: T0, type: "created", cwd: repo }, { ts: T0 + 1000, type: "turn_done" }].map((l) => JSON.stringify(l)).join("\n");
    writeFileSync(join(home, "agents", "rn-big1.jsonl"), lines);
    assert.deepEqual(await readRunActivity("rn-big1", { home }), { startMs: T0, endMs: T0 + 1000, writeMs: [], effectMs: [], cwd: repo });
    assert.equal(await readRunActivity("rn-big1", { home, maxBytes: 10 }), null);
    assert.ok(MAX_RUN_LOG_BYTES >= 16 * 1024 * 1024 && MAX_RUN_LOG_BYTES <= 64 * 1024 * 1024, "real logs reach 7+ MB");
    // origin/HEAD, origin/master and master all at one sha: one merge-base, one count.
    git(repo, ["checkout", "-q", "-b", UNIT]);
    commitFile(repo, "a.txt", T0 + 5 * MIN);
    const main = git(repo, ["rev-parse", "master"]);
    git(repo, ["update-ref", "refs/remotes/origin/master", main]);
    git(repo, ["update-ref", "refs/remotes/origin/HEAD", main]);
    const calls = [];
    const counting = async (cwd, args) => {
      calls.push(args[0] === "merge-base" && args[1] !== "--is-ancestor" ? "mb" : args[0] === "rev-list" && args[1] === "--count" ? "count" : "");
      try { return git(cwd, args); } catch { return null; }
    };
    const ev = await loadWriterEvidence({ cwd: repo, branch: UNIT, runs: [], git: counting });
    assert.equal(ev.commits.length, 1);
    assert.equal(calls.filter((c) => c === "mb").length, 1);
    assert.equal(calls.filter((c) => c === "count").length, 1);
  }),
);

test(
  "rn-80f82116e662 L1: a failed or empty `rev-list --count` is no fork point (never Number(\"\") = 0)",
  withRepo(async ({ repo }) => {
    git(repo, ["checkout", "-q", "-b", UNIT]);
    commitFile(repo, "a.txt", T0 + 5 * MIN);
    const realGit = async (cwd, args) => {
      try { return git(cwd, args); } catch { return null; }
    };
    for (const bad of ["", "  \n", null, "abc", "-1", "1e3"]) {
      const stub = async (cwd, args) => (args[0] === "rev-list" && args[1] === "--count" ? bad : realGit(cwd, args));
      assert.equal(await loadWriterEvidence({ cwd: repo, branch: UNIT, runs: [], git: stub }), null, JSON.stringify(bad));
    }
    assert.ok(await loadWriterEvidence({ cwd: repo, branch: UNIT, runs: [], git: realGit }));
  }),
);

test(
  "end to end: a Gemini run that only read the branch drops out; Claude's commit keeps Claude (temp repo + runner logs)",
  withRepo(async ({ dir, repo }) => {
    git(repo, ["checkout", "-q", "-b", UNIT]);
    commitFile(repo, "claude.txt", T0 + 30 * MIN);
    const home = join(dir, "runner");
    mkdirSync(join(home, "agents"), { recursive: true });
    const write = (id, lines) => writeFileSync(join(home, "agents", `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n"));
    write("rn-gemini1", [
      { ts: T0, type: "created", cwd: repo },
      { ts: T0 + MIN, type: "tool", phase: "call", kind: "execute", name: "git log", command: "git log --oneline" },
      // The host's own spelling (C:\home\u\... on win32: a driveless /home/... beside a C:\ cwd fails closed, rn-dd18749cdafb M1).
      { ts: T0 + 2 * MIN, type: "tool", phase: "call", kind: "edit", name: `File ${path.resolve("/home/u/.gemini/antigravity-cli/brain/x/scratch/p.gd")}` },
      { ts: T0 + 3 * MIN, type: "turn_done" },
    ]);
    write("rn-claude1", [
      { ts: T0 + 20 * MIN, type: "created", cwd: repo },
      { ts: T0 + 25 * MIN, type: "tool", phase: "call", name: "Edit", input: { file_path: `${repo}/claude.txt` } },
      { ts: T0 + 30 * MIN, type: "tool", phase: "call", name: "Bash", input: { command: "git commit -am x" } },
      { ts: T0 + 31 * MIN, type: "turn_done" },
    ]);
    const agents = [{ ...CLAUDE, cwd: repo }, { ...GEMINI, cwd: repo, status: "closed" }];
    const evidence = ({ branch, base, runs }) => loadWriterEvidence({ cwd: repo, branch, base, runs, home });
    const got = await resolveWriterFamilies({ labels: {}, cwd: repo, agents, evidence });
    assert.deepEqual(core(got), { families: ["claude"], source: "branch", branch: UNIT, scope: "branch" });
    // The same Gemini run with one in-worktree edit it never committed: a writer again.
    write("rn-gemini1", [
      { ts: T0, type: "created", cwd: repo },
      { ts: T0 + MIN, type: "tool", phase: "call", kind: "edit", name: "File claude.txt" },
      { ts: T0 + 3 * MIN, type: "turn_done" },
    ]);
    const again = await resolveWriterFamilies({ labels: {}, cwd: repo, agents, evidence });
    assert.deepEqual(again.families, ["claude", "gemini"]);
  }),
);

// ---- idea-1782 BRG hub-b4b3 (probe rn-2a10c572eb22 case 1): once main merged the branch, the fork point moved up to the review
// base, so the branch's earlier own commits sit below it and were never loaded: their runs had no own commit and every may-write
// call they ever made counted. The branch reflog (refs/heads/<b>) plus the run's worktree HEAD reflog give them back, ONLY as
// own-commit times (inScope:false): they never scope a commit in, never count as unexplained.

/** Temp repo: main checkout at dir/main, the unit branch in a linked worktree dir/wt/worktrees/UNIT (the runs' cwd). */
function withUnitWorktree(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "vs-rw-rl-"));
    const main = join(dir, "main");
    const wt = join(dir, "wt", "worktrees", UNIT);
    mkdirSync(main, { recursive: true });
    try {
      git(main, ["init", "-q"]);
      commitFile(main, "root.txt", T0 - 60 * MIN);
      git(main, ["worktree", "add", "-q", "-b", UNIT, wt, "master"], T0);
      const home = join(dir, "runner");
      mkdirSync(join(home, "agents"), { recursive: true });
      const write = (id, lines) => writeFileSync(join(home, "agents", `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n"));
      /** A finished run in `cwd`: created at start, an in-worktree Edit at each of `edits`, last event at end. */
      const runLog = (id, cwd, start, end, edits = []) =>
        write(id, [
          { ts: start, type: "created", cwd },
          ...edits.map((ts) => ({ ts, type: "tool", phase: "call", name: "Edit", input: { file_path: `${cwd}/x.txt` } })),
          { ts: end, type: "turn_done" },
        ]);
      await fn({ dir, main, wt, home, runLog });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** hub-b4b3 shape: Gemini commits w1 on the branch, main merges it, Claude commits c1 on top; review base = w1 (= fork point). */
function hubB4b3({ main, wt, runLog }) {
  runLog("rn-gemini1", wt, T0 + MIN, T0 + 10 * MIN, [T0 + 2 * MIN, T0 + 5 * MIN]); // edits, then commits them; nothing after
  const w1 = commitFile(wt, "gemini.txt", T0 + 8 * MIN);
  git(main, ["merge", "-q", "--no-ff", "--no-edit", UNIT], T0 + 15 * MIN); // main merged the branch: fork point = w1
  runLog("rn-claude1", wt, T0 + 20 * MIN, T0 + 30 * MIN, [T0 + 22 * MIN]);
  const c1 = commitFile(wt, "claude.txt", T0 + 25 * MIN);
  const agents = [{ ...CLAUDE, cwd: wt }, { ...GEMINI, cwd: wt, status: "closed" }];
  return { w1, c1, agents };
}

test(
  "idea-1782 hub-b4b3: a run whose own commit sits below the fork point (main merged the branch) is dropped when it made no may-write call after it",
  withUnitWorktree(async (ctx) => {
    const { wt, home } = ctx;
    const { w1, c1, agents } = hubB4b3(ctx);
    const labels = { reviewRange: w1 };
    const evidence = ({ branch, base, runs }) => loadWriterEvidence({ cwd: wt, branch, base, runs, home });
    const ev = await loadWriterEvidence({ cwd: wt, branch: UNIT, base: w1, runs: agents, home });
    assert.equal(ev.range, true);
    assert.deepEqual(ev.commits.filter((c) => c.inScope).map((c) => c.sha), [c1], "the scope is unchanged: c1 only");
    const own = ev.commits.find((c) => c.sha === w1);
    assert.ok(own, "w1 comes back from the branch reflog");
    assert.equal(own.inScope, false);
    assert.deepEqual(own.cwds, [wt]);
    const got = await resolveWriterFamilies({ labels, cwd: wt, agents, evidence });
    assert.deepEqual(core(got), { families: ["claude"], source: "branch", branch: UNIT, scope: "range" });
    // The same Gemini run with one more edit after its own commit: edits left for Claude to commit, still a writer.
    runLogAfter(ctx, T0 + 9 * MIN);
    const again = await resolveWriterFamilies({ labels, cwd: wt, agents, evidence });
    assert.deepEqual(again.families, ["claude", "gemini"]);
  }),
);
test(
  "rn-24ee81d973c6 M1: an automatic `git merge` in the branch reflog never sets a run's last own commit (its dirty edits stay counted)",
  withUnitWorktree(async (ctx) => {
    const { main, wt, home, runLog } = ctx;
    // Gemini edits a.txt (never committed), then merges master (which touched only b.txt) and exits. The merge commit is made
    // in its worktree on the branch ("merge master: Merge made by the 'ort' strategy."), but it never carried a.txt.
    runLog("rn-gemini1", wt, T0 + MIN, T0 + 10 * MIN, [T0 + 2 * MIN]);
    writeFileSync(join(wt, "a.txt"), "gemini edit\n");
    commitFile(main, "b.txt", T0 + 6 * MIN);
    git(wt, ["merge", "--no-ff", "--no-edit", "master"], T0 + 8 * MIN);
    const mg = git(wt, ["rev-parse", "HEAD"]);
    assert.match(git(wt, ["reflog", "-1", "--format=%gs", `refs/heads/${UNIT}`]), /^merge master: Merge made by /);
    git(main, ["merge", "-q", "--no-ff", "--no-edit", UNIT], T0 + 15 * MIN); // main merged the branch: fork point = mg
    // Claude later commits everything, sweeping Gemini's dirty a.txt into the reviewed range.
    runLog("rn-claude1", wt, T0 + 20 * MIN, T0 + 30 * MIN, [T0 + 22 * MIN]);
    writeFileSync(join(wt, "claude.txt"), "claude\n");
    git(wt, ["add", "-A"]);
    git(wt, ["commit", "-q", "-m", "c1"], T0 + 25 * MIN);
    const agents = [{ ...CLAUDE, cwd: wt }, { ...GEMINI, cwd: wt, status: "closed" }];
    const ev = await loadWriterEvidence({ cwd: wt, branch: UNIT, base: mg, runs: agents, home });
    assert.ok(!ev.commits.some((c) => c.sha === mg), "an automatic merge is never recovered from the reflog");
    const evidence = ({ branch, base, runs }) => loadWriterEvidence({ cwd: wt, branch, base, runs, home });
    const got = await resolveWriterFamilies({ labels: { reviewRange: mg }, cwd: wt, agents, evidence });
    assert.deepEqual(got.families, ["claude", "gemini"]);
  }),
);
test(
  "rn-24ee81d973c6 M1: a reflog line is recovered only with an own-commit subject AND one parent (each check alone holds)",
  withUnitWorktree(async (ctx) => {
    const { wt, home } = ctx;
    const { w1, agents } = hubB4b3(ctx);
    const realGit = async (cwd, args) => {
      try { return git(cwd, args); } catch { return null; }
    };
    const ct = Number(git(wt, ["log", "-1", "--format=%ct", w1]));
    const parent = git(wt, ["rev-parse", `${w1}^`]);
    const load = (subject, parents) => {
      const line = [w1, `refs/heads/${UNIT}@{${ct}}`, String(ct), parents, subject].join("\x1f");
      const stub = async (cwd, args) => (args.includes("-g") ? line : realGit(cwd, args));
      return loadWriterEvidence({ cwd: wt, branch: UNIT, base: w1, runs: agents, home, git: stub });
    };
    const has = (ev) => ev.commits.some((c) => c.sha === w1);
    assert.ok(has(await load("commit: gemini.txt", parent)), "control: a one-parent `commit:` move is recovered");
    assert.ok(!has(await load("merge master: Merge made by the 'ort' strategy.", parent)), "an automatic merge subject never is");
    assert.ok(!has(await load("commit (merge): Merge branch 'master'", parent)), "a `commit (merge)` subject never is");
    assert.ok(!has(await load("commit: gemini.txt", `${parent} ${parent}`)), "a two-parent commit never is");
  }),
);
test(
  "rn-24ee81d973c6 L2: a file named HEAD (or refs/heads/<branch>) in the worktree does not make the reflog reads ambiguous",
  withUnitWorktree(async (ctx) => {
    const { wt, home } = ctx;
    const { w1, agents } = hubB4b3(ctx);
    writeFileSync(join(wt, "HEAD"), "x\n");
    mkdirSync(join(wt, "refs", "heads"), { recursive: true });
    writeFileSync(join(wt, "refs", "heads", UNIT), "x\n");
    const ev = await loadWriterEvidence({ cwd: wt, branch: UNIT, base: w1, runs: agents, home });
    assert.ok(ev.commits.some((c) => c.sha === w1 && !c.inScope), "w1 still comes back from both reflogs");
  }),
);
function runLogAfter({ wt, runLog }, ts) {
  runLog("rn-gemini1", wt, T0 + MIN, T0 + 10 * MIN, [T0 + 2 * MIN, T0 + 5 * MIN, ts]);
}

test(
  "idea-1782 reflog: no branch reflog (or a git that cannot read it) = today's result; a truncated reflog read never fails",
  withUnitWorktree(async (ctx) => {
    const { main, wt, home } = ctx;
    const { w1, c1, agents } = hubB4b3(ctx);
    const labels = { reviewRange: w1 };
    const realGit = async (cwd, args) => {
      try { return git(cwd, args); } catch { return null; }
    };
    // Reflog reads fail (or are empty): only fork..tip, exactly as before the fix.
    for (const reflog of [null, ""]) {
      const stub = async (cwd, args) => (args.includes("-g") ? reflog : realGit(cwd, args));
      const ev = await loadWriterEvidence({ cwd: wt, branch: UNIT, base: w1, runs: agents, home, git: stub });
      assert.deepEqual(ev.commits.map((c) => [c.sha, c.inScope]), [[c1, true]], JSON.stringify(reflog));
      const got = await resolveWriterFamilies({ labels, cwd: wt, agents, evidence: ({ branch, base, runs }) => loadWriterEvidence({ cwd: wt, branch, base, runs, home, git: stub }) });
      assert.deepEqual(got.families, ["claude", "gemini"]);
    }
    // rn-24ee81d973c6 L1: a reflog read returning more lines than the cap: lines past MAX_BRANCH_COMMITS are ignored, the read
    // still succeeds. Valid-format filler own-commit lines (sha, %gd, %ct, one parent, `commit:` subject) come first; w1's real
    // line sits at index `at`. At index MAX_BRANCH_COMMITS it is past the cap (not recovered); one earlier it is recovered.
    const ct = Number(git(wt, ["log", "-1", "--format=%ct", w1]));
    const parent = git(wt, ["rev-parse", `${w1}^`]);
    const line = (sha) => [sha, `refs/heads/${UNIT}@{${ct}}`, String(ct), parent, "commit: filler"].join("\x1f");
    const floodAt = (at) => {
      const lines = Array.from({ length: at }, (_, i) => line((i + 1).toString(16).padStart(40, "0")));
      lines.push(line(w1), ...Array.from({ length: 5 }, (_, i) => line((at + i + 2).toString(16).padStart(40, "0"))));
      return async (cwd, args) => (args.includes("-g") ? lines.join("\n") : realGit(cwd, args));
    };
    const capped = await loadWriterEvidence({ cwd: wt, branch: UNIT, base: w1, runs: agents, home, git: floodAt(MAX_BRANCH_COMMITS) });
    assert.deepEqual(capped.commits.map((c) => [c.sha, c.inScope]), [[c1, true]], "w1 past the cap is not recovered");
    const inCap = await loadWriterEvidence({ cwd: wt, branch: UNIT, base: w1, runs: agents, home, git: floodAt(MAX_BRANCH_COMMITS - 1) });
    assert.deepEqual(inCap.commits.map((c) => [c.sha, c.inScope]), [[c1, true], [w1, false]], "control: w1 inside the cap is");
    // The branch reflog really gone (expired): today's result.
    git(main, ["reflog", "expire", "--expire=all", "--all"]);
    git(wt, ["reflog", "expire", "--expire=all", "--all"]);
    const ev = await loadWriterEvidence({ cwd: wt, branch: UNIT, base: w1, runs: agents, home });
    assert.deepEqual(ev.commits.map((c) => [c.sha, c.inScope]), [[c1, true]]);
    const got = await resolveWriterFamilies({ labels, cwd: wt, agents, evidence: ({ branch, base, runs }) => loadWriterEvidence({ cwd: wt, branch, base, runs, home }) });
    assert.deepEqual(got.families, ["claude", "gemini"]);
  }),
);

test(
  "idea-1782 reflog: run A's reflog commit never gives run B a last own commit (outside B's lifetime, or B in another worktree)",
  withUnitWorktree(async (ctx) => {
    const { dir, main, wt, home, runLog } = ctx;
    const { w1, agents } = hubB4b3(ctx);
    // B1: same worktree, edits at +3 min, ended at +6 min (before w1 at +8): w1 is not its commit.
    runLog("rn-gemini2", wt, T0 + 3 * MIN, T0 + 6 * MIN, [T0 + 3 * MIN]);
    // B2: another worktree of the same repo, labelled with the branch, alive over w1 with an edit before it.
    const other = join(dir, "wt", "worktrees", "other-unit");
    git(main, ["worktree", "add", "-q", "-b", "other-unit", other, "master"], T0 - MIN);
    runLog("rn-gemini3", other, T0 + 4 * MIN, T0 + 12 * MIN, [T0 + 4 * MIN]);
    const b1 = { ...GEMINI, id: "rn-gemini2", cwd: wt, status: "closed" };
    const b2 = { ...GEMINI, id: "rn-gemini3", cwd: other, status: "closed", labels: { ...GEMINI.labels, branch: UNIT } };
    const all = [...agents, b1, b2];
    const ev = await loadWriterEvidence({ cwd: wt, branch: UNIT, base: w1, runs: all, home });
    assert.deepEqual(ev.commits.find((c) => c.sha === w1)?.cwds, [wt], "w1 was made in the unit worktree only");
    assert.deepEqual(ids(writerRunsByEvidence(all, ev)), ["rn-claude1", "rn-gemini2", "rn-gemini3"]);
  }),
);

test(
  "idea-1782 reflog: mainline commits (made in another worktree, fast-forwarded or committed there on the branch) are never credited",
  withUnitWorktree(async (ctx) => {
    const { main, wt, home, runLog } = ctx;
    const { w1, agents } = hubB4b3(ctx);
    // A Gemini run in the unit worktree, alive while the lead commits m1 on master in the main checkout, with an edit before it.
    runLog("rn-gemini4", wt, T0 + 31 * MIN, T0 + 40 * MIN, [T0 + 32 * MIN]);
    const m1 = commitFile(main, "lead.txt", T0 + 34 * MIN);
    // A commit made on the branch while it was checked out in the MAIN checkout (another worktree), during gemini4's lifetime.
    git(wt, ["checkout", "-q", "--detach"]);
    git(main, ["checkout", "-q", UNIT]);
    const away = commitFile(main, "away.txt", T0 + 36 * MIN);
    git(main, ["checkout", "-q", "master"]);
    git(wt, ["checkout", "-q", UNIT]);
    // The lead merges the branch on main; the unit worktree fast-forwards to it 1 s later (a move within the skew, not a commit).
    git(main, ["merge", "-q", "--no-ff", "--no-edit", UNIT], T0 + 38 * MIN);
    const m2 = git(main, ["rev-parse", "HEAD"]);
    git(wt, ["merge", "-q", "--ff-only", "master"], T0 + 38 * MIN + 1000);
    const c2 = commitFile(wt, "claude2.txt", T0 + 50 * MIN);
    runLog("rn-claude2", wt, T0 + 45 * MIN, T0 + 55 * MIN, [T0 + 46 * MIN]);
    const g4 = { ...GEMINI, id: "rn-gemini4", cwd: wt, status: "closed" };
    const c2run = { ...CLAUDE, id: "rn-claude2", cwd: wt };
    const all = [...agents, g4, c2run];
    const ev = await loadWriterEvidence({ cwd: wt, branch: UNIT, base: w1, runs: all, home });
    assert.ok(ev);
    assert.deepEqual(ev.commits.filter((c) => c.inScope).map((c) => c.sha), [c2], "m1, away and m2 are all below the fork point");
    // Own-commit entries: w1 and c1 only (c1 is a pre-fork own commit too now); never m1 (mainline), m2 (a fast-forward) or
    // away (made on the branch, but in the main checkout).
    const own = ev.commits.filter((c) => !c.inScope);
    for (const sha of [m1, m2, away]) assert.ok(!own.some((c) => c.sha === sha), sha);
    assert.ok(own.some((c) => c.sha === w1));
    const r = writerRunsByEvidence(all, ev);
    assert.ok(ids(r).includes("rn-gemini4"), "gemini4's edit before m1 / away still counts");
  }),
);

test("idea-1782 reflog: own-commit entries (inScope:false + cwds) only set a run's last own commit, in its own worktree", () => {
  const WT2 = `/home/u/.vibesquad/worktrees/VibeSquad/other`;
  const activity = { "rn-claude1": act(T0 + 20 * MIN, T0 + 35 * MIN, []), "rn-gemini1": act(T0, T0 + 10 * MIN, [T0 + 2 * MIN]) };
  const own = commit("w1", T0 + 8 * MIN, { inScope: false, cwds: [CWD] });
  const base = [commit("c1", T0 + 30 * MIN)];
  const gem = { ...GEMINI, status: "closed" };
  assert.deepEqual(ids(writerRunsByEvidence([CLAUDE, gem], { commits: base, activity })), ["rn-claude1", "rn-gemini1"]);
  assert.deepEqual(ids(writerRunsByEvidence([CLAUDE, gem], { commits: [...base, own], activity })), ["rn-claude1"]);
  // Made in another worktree: not this run's commit.
  assert.deepEqual(ids(writerRunsByEvidence([CLAUDE, gem], { commits: [...base, { ...own, cwds: [WT2] }], activity })), ["rn-claude1", "rn-gemini1"]);
  assert.deepEqual(ids(writerRunsByEvidence([CLAUDE, gem], { commits: [...base, { ...own, cwds: [] }], activity })), ["rn-claude1", "rn-gemini1"]);
  // Never scope: an own-commit entry alone is no in-scope commit (fallback), and one in no lifetime is not unexplained.
  const alone = writerRunsByEvidence([CLAUDE, gem], { commits: [own], activity });
  assert.equal(alone.fallback, true);
  assert.equal(alone.unexplained, undefined);
  const stray = writerRunsByEvidence([CLAUDE, gem], { commits: [...base, commit("x", T0 + 90 * MIN, { inScope: false, cwds: [CWD] })], activity });
  assert.equal(stray.fallback, false);
  assert.equal(stray.unexplained, undefined);
  // rn-24ee81d973c6 M1: a merge-flagged (or unflagged) own-commit entry never sets a last own commit: the run stays a writer.
  for (const merge of [true, undefined]) {
    const m = writerRunsByEvidence([CLAUDE, gem], { commits: [...base, { ...own, merge }], activity });
    assert.deepEqual(ids(m), ["rn-claude1", "rn-gemini1"], String(merge));
  }
  // In-range merges are unchanged: an in-scope merge in a run's lifetime still makes it a writer.
  const inRangeMerge = commit("m", T0 + 8 * MIN, { merge: true });
  assert.deepEqual(ids(writerRunsByEvidence([CLAUDE, gem], { commits: [...base, inRangeMerge], activity })), ["rn-claude1", "rn-gemini1"]);
});

// rn-8e0f5a3b7e11 (1219C-G sol): the exact --text / --filter reads are scoped to the subcommands that have them, and the
// whole argv is scanned (git may read `--` as an option's value and keep parsing options).
test("1219C-G sol H1/H2/H4: cat-file --text is --textconv, options after `--` still count, branch formatting is no list mode", () => {
  for (const cmd of [
    "git cat-file --text HEAD:a.js", // git resolves cat-file --text to --textconv
    "git cat-file --filter=blob:none HEAD:a.js", // an older cat-file reads --filter as --filters
    "git log --grep -- --output=x",
    "git diff --no-index -- --ext-diff a b",
    "git log -- --textconv",
    "git show --show-signature HEAD",
    "git log --show-sig -1",
    "git branch --format=x newbranch",
    "git branch --sort=refname newbranch",
    "git branch -v newbranch",
  ]) {
    assert.equal(shellMayWrite(cmd), true, cmd);
  }
  for (const cmd of [
    "git diff --text HEAD",
    "git log -p --text -1",
    "git rev-list --filter=blob:none --objects HEAD",
    "git branch '--format=%(refname)' --list 'feat*'",
    "git branch --contains HEAD",
    "git branch -vv",
  ]) {
    assert.equal(shellMayWrite(cmd), false, cmd);
  }
});


// ---- idea-2950 A: writer attribution from observed effects

test("idea-2950 A: toolCallWriteEffect splits structured edits (write) from calls that only may write (maybe)", () => {
  const cwd = "/home/u/.vibesquad/worktrees/VibeSquad/unit-x";
  const claude = (name, input = {}) => ({ type: "tool", phase: "call", name, input });
  const acp = (kind, name, command) => ({ type: "tool", phase: "call", kind, name, ...(command ? { command } : {}) });
  assert.equal(toolCallWriteEffect(claude("Edit", { file_path: `${cwd}/a.ts` }), cwd), "write");
  assert.equal(toolCallWriteEffect(claude("Write", { file_path: "src/a.ts" }), cwd), "write");
  assert.equal(toolCallWriteEffect(claude("NotebookEdit", { notebook_path: `${cwd}/n.ipynb` }), cwd), "write");
  assert.equal(toolCallWriteEffect(claude("apply_patch"), cwd), "write");
  assert.equal(toolCallWriteEffect(claude("Edit", { file_path: "../other-unit/a.ts" }), cwd), "none");
  assert.equal(toolCallWriteEffect(acp("edit", "File src/a.ts"), cwd), "write");
  assert.equal(toolCallWriteEffect(acp("delete", "File a.ts"), cwd), "write");
  assert.equal(toolCallWriteEffect(acp("move", "Move a b"), cwd), "write");
  // Read-only reads stay "none".
  assert.equal(toolCallWriteEffect(claude("Bash", { command: "git log --oneline -5" }), cwd), "none");
  assert.equal(toolCallWriteEffect(acp("execute", "git diff", "git diff --stat"), cwd), "none");
  assert.equal(toolCallWriteEffect(acp("read", "File a.ts"), cwd), "none");
  // Uncertain: test runners, cap-cut ACP commands, missing commands, unknown tools / kinds, subagents, null entries.
  assert.equal(toolCallWriteEffect(claude("Bash", { command: "npm test" }), cwd), "maybe");
  assert.equal(toolCallWriteEffect(claude("Bash", {}), cwd), "maybe");
  assert.equal(toolCallWriteEffect(acp("execute", "long", `git log ${"x".repeat(600)}`), cwd), "maybe");
  assert.equal(toolCallWriteEffect(acp("execute", "no command"), cwd), "maybe");
  assert.equal(toolCallWriteEffect(acp("other", "Run schedule"), cwd), "maybe");
  assert.equal(toolCallWriteEffect(acp("brand_new_kind", "x"), cwd), "maybe");
  assert.equal(toolCallWriteEffect(claude("Agent", { prompt: "go" }), cwd), "maybe");
  assert.equal(toolCallWriteEffect(claude("SomeNewTool"), cwd), "maybe");
  assert.equal(toolCallWriteEffect(null, cwd), "maybe");
  // toolCallMayWrite is unchanged: anything but "none".
  assert.equal(toolCallMayWrite(claude("Bash", { command: "npm test" }), cwd), true);
  assert.equal(toolCallMayWrite(claude("apply_patch"), cwd), true);
});

test("idea-2950 A: runActivityFromLog records structured-edit times (effectMs) and the judged cwd", () => {
  const cwd = "/w/unit-x";
  const lines = [
    { ts: T0, type: "created", cwd },
    { ts: T0 + 1000, type: "tool", phase: "call", kind: "execute", name: "npm test", command: "npm test" },
    { ts: T0 + 2000, type: "tool", phase: "call", kind: "edit", name: "File src/a.ts" },
    { ts: T0 + 3000, type: "tool", phase: "call", kind: "execute", name: "git log", command: "git log --oneline" },
    { ts: T0 + 4000, type: "turn_done" },
  ].map((l) => JSON.stringify(l)).join("\n");
  assert.deepEqual(runActivityFromLog(lines), { startMs: T0, endMs: T0 + 4000, writeMs: [T0 + 1000, T0 + 2000], effectMs: [T0 + 2000], cwd });
});

test("idea-2950 A: a read-only (maybe-only) run is no writer when observed unchanged; missing telemetry stays a writer", () => {
  const commits = [commit("c1", T0 + 5 * MIN)];
  const claudeAct = act2(T0, T0 + 10 * MIN, [], [T0 + 4 * MIN]);
  const gem = { ...GEMINI, status: "closed" };
  const gemAct = act2(T0 + 20 * MIN, T0 + 25 * MIN, [T0 + 21 * MIN, T0 + 22 * MIN]); // long ACP command, npm test ...
  const clean = { clean: true, lastMoveMs: T0 + 5 * MIN }; // last reflog move = the claude commit
  const judge = (activity, observed) => ids(writerRunsByEvidence([CLAUDE, gem], { commits, activity, ...(observed === undefined ? {} : { observed }) }));
  const activity = { "rn-claude1": claudeAct, "rn-gemini1": gemAct };
  // Observed: clean tree, no move since its calls -> read-only activity does not make a writer.
  assert.deepEqual(judge(activity, { "rn-gemini1": clean }), ["rn-claude1"]);
  // Missing telemetry (no observed map, a null entry, an old-shape activity record) -> conservative: still a writer.
  assert.deepEqual(judge(activity), ["rn-claude1", "rn-gemini1"]);
  assert.deepEqual(judge(activity, { "rn-gemini1": null }), ["rn-claude1", "rn-gemini1"]);
  assert.deepEqual(judge({ ...activity, "rn-gemini1": act(T0 + 20 * MIN, T0 + 25 * MIN, [T0 + 21 * MIN]) }, { "rn-gemini1": clean }), ["rn-claude1", "rn-gemini1"]);
  // Observed file change: a dirty tree, or a HEAD / stash move after (or just before) its first may-write call -> writer.
  assert.deepEqual(judge(activity, { "rn-gemini1": { clean: false } }), ["rn-claude1", "rn-gemini1"]);
  assert.deepEqual(judge(activity, { "rn-gemini1": { clean: true, lastMoveMs: T0 + 30 * MIN } }), ["rn-claude1", "rn-gemini1"]);
  assert.deepEqual(judge(activity, { "rn-gemini1": { clean: true, lastMoveMs: T0 + 21 * MIN - OBSERVED_CHANGE_SLACK_MS } }), ["rn-claude1", "rn-gemini1"]);
  assert.deepEqual(judge(activity, { "rn-gemini1": { clean: true, lastMoveMs: NaN } }), ["rn-claude1", "rn-gemini1"]);
  // A structured edit (Edit / ACP edit) is a write whatever the worktree shows.
  assert.deepEqual(judge({ ...activity, "rn-gemini1": act2(T0 + 20 * MIN, T0 + 25 * MIN, [T0 + 21 * MIN], [T0 + 22 * MIN]) }, { "rn-gemini1": clean }), ["rn-claude1", "rn-gemini1"]);
});

test("idea-2950 A r4 (rn-acbb721d8c86 M1): 300k late may-write calls, no observation -> writer, no stack overflow", () => {
  const commits = [commit("c1", T0 + 5 * MIN)];
  const gem = { ...GEMINI, status: "closed" };
  const writeMs = Array.from({ length: 300_000 }, (_, i) => T0 + 21 * MIN + (i % 60_000));
  const activity = { "rn-claude1": act2(T0, T0 + 10 * MIN, [], [T0 + 4 * MIN]), "rn-gemini1": { startMs: T0 + 20 * MIN, endMs: T0 + 25 * MIN, writeMs, effectMs: [], cwd: CWD } };
  assert.throws(() => Math.min(...writeMs), RangeError); // the old spread
  const judge = (observed) => ids(writerRunsByEvidence([CLAUDE, gem], { commits, activity, ...(observed === undefined ? {} : { observed }) }));
  assert.deepEqual(judge(), ["rn-claude1", "rn-gemini1"]); // production default: observation off
  assert.deepEqual(judge({}), ["rn-claude1", "rn-gemini1"]);
  assert.deepEqual(judge({ "rn-gemini1": null }), ["rn-claude1", "rn-gemini1"]);
  // With an observation the earliest call is still found (loop): clean before it clears, a move after it does not.
  assert.deepEqual(judge({ "rn-gemini1": { clean: true, lastMoveMs: T0 + 5 * MIN } }), ["rn-claude1"]);
  assert.deepEqual(judge({ "rn-gemini1": { clean: true, lastMoveMs: T0 + 21 * MIN + 1 } }), ["rn-claude1", "rn-gemini1"]);
});

test("idea-2950 A: commit-authored runs stay writers; a commit at or after the call voids the observation", () => {
  // Gemini looked around first (maybe-only), Claude committed later: the commit may hold Gemini's edits -> both count.
  const commits = [commit("c1", T0 + 30 * MIN)];
  const activity = { "rn-gemini1": act2(T0, T0 + 10 * MIN, [T0 + 5 * MIN]), "rn-claude1": act2(T0 + 20 * MIN, T0 + 35 * MIN, [], [T0 + 25 * MIN]) };
  const observed = { "rn-gemini1": { clean: true, lastMoveMs: -Infinity }, "rn-claude1": { clean: true, lastMoveMs: -Infinity } };
  assert.deepEqual(ids(writerRunsByEvidence([CLAUDE, { ...GEMINI, status: "closed" }], { commits, activity, observed })), ["rn-claude1", "rn-gemini1"]);
  // A run whose commit falls in its lifetime is a writer even with a clean, unmoved observation and no edit call logged.
  const own = { "rn-claude1": act2(T0 + 20 * MIN, T0 + 35 * MIN, [T0 + 30 * MIN]), "rn-gemini1": act2(T0, T0 + 10 * MIN) };
  assert.deepEqual(ids(writerRunsByEvidence([CLAUDE, { ...GEMINI, status: "closed" }], { commits, activity: own, observed })), ["rn-claude1"]);
  // observedNoChangeSince: every commit time (author or committer) is checked; an unparsed one cannot be placed.
  const obs = { clean: true, lastMoveMs: T0 };
  assert.equal(observedNoChangeSince(obs, T0 + 10 * MIN, [commit("a", T0 + MIN)]), true);
  assert.equal(observedNoChangeSince(obs, T0 + 10 * MIN, [commit("a", T0 + MIN, { commitMs: T0 + 11 * MIN })]), false);
  assert.equal(observedNoChangeSince(obs, T0 + 10 * MIN, [commit("a", T0 + MIN, { authorMs: NaN })]), false);
  assert.equal(observedNoChangeSince(obs, NaN, []), false);
  assert.equal(observedNoChangeSince(null, T0 + 10 * MIN, []), false);
  assert.equal(observedNoChangeSince({ clean: "yes", lastMoveMs: T0 }, T0 + 10 * MIN, []), false);
});

/** idea-2950 A r2: set the ref / reflog file mtimes the observation reads (kernel clock) to `ms`, as if nothing moved since. */
function ageRefs(repo, ms) {
  const g = join(repo, ".git");
  for (const f of ["HEAD", "logs/HEAD", `refs/heads/${UNIT}`, `logs/refs/heads/${UNIT}`, "refs/stash", "logs/refs/stash", "packed-refs", "refs", "logs/refs"]) {
    try {
      utimesSync(join(g, f), ms / 1000, ms / 1000);
    } catch {}
  }
}

test(
  "idea-2950 A: loadWriterEvidence observes the run's worktree: clean = not a writer; an untracked file, a HEAD move or no reflog = writer",
  withRepo(async ({ dir, repo }) => {
    git(repo, ["checkout", "-q", "-b", UNIT], T0 - 30 * MIN);
    commitFile(repo, "a.txt", T0 + 5 * MIN);
    const home = join(dir, "runner");
    mkdirSync(join(home, "agents"), { recursive: true });
    const write = (id, lines) => writeFileSync(join(home, "agents", `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n"));
    write("rn-claude1", [
      { ts: T0, type: "created", cwd: repo },
      { ts: T0 + 4 * MIN, type: "tool", phase: "call", name: "Edit", input: { file_path: `${repo}/a.txt` } },
      { ts: T0 + 5 * MIN, type: "tool", phase: "call", name: "Bash", input: { command: "git commit -m a" } },
      { ts: T0 + 6 * MIN, type: "turn_done" },
    ]);
    // A read-only ACP run after the commit: a cap-cut command, a test runner, a git read.
    write("rn-gemini1", [
      { ts: T0 + 20 * MIN, type: "created", cwd: repo },
      { ts: T0 + 21 * MIN, type: "tool", phase: "call", kind: "execute", name: "long", command: `git log ${"x".repeat(600)}` },
      { ts: T0 + 22 * MIN, type: "tool", phase: "call", kind: "execute", name: "npm test", command: "npm test" },
      { ts: T0 + 23 * MIN, type: "tool", phase: "call", kind: "execute", name: "git diff", command: "git diff --stat" },
      { ts: T0 + 25 * MIN, type: "turn_done" },
    ]);
    const runs = [{ ...CLAUDE, cwd: repo }, { ...GEMINI, cwd: repo, status: "closed" }];
    const judge = async () => {
      const ev = await loadWriterEvidence({ cwd: repo, branch: UNIT, runs, home, observe: true });
      return { ev, writers: ids(writerRunsByEvidence(runs, ev)) };
    };
    // Refs last touched (kernel clock) right after the claude commit.
    ageRefs(repo, T0 + 5 * MIN);
    // rn-4fffb33a146e H1: observation is opt-in. The default call (every loader caller in this branch, Tier A admission's
    // elevated / no-tip path included) runs no observer (no ls-files / status) and keeps the strict rule: both write.
    const seen = [];
    const counting = async (cwd, args) => {
      seen.push(args.join(" "));
      return defaultGit(cwd, args);
    };
    const strict = await loadWriterEvidence({ cwd: repo, branch: UNIT, runs, home, git: counting });
    assert.deepEqual(strict.observed, {});
    assert.ok(seen.length > 0);
    assert.equal(seen.filter((a) => /\b(ls-files|status)\b/.test(a)).length, 0, seen.join("\n"));
    assert.deepEqual(ids(writerRunsByEvidence(runs, strict)), ["rn-claude1", "rn-gemini1"]);
    assert.deepEqual(writerFamiliesFromAgents(UNIT, runs, strict), ["claude", "gemini"]);
    const notTrue = await loadWriterEvidence({ cwd: repo, branch: UNIT, runs, home, observe: "yes" });
    assert.deepEqual(notTrue.observed, {});
    let { ev, writers } = await judge();
    assert.equal(ev.observed["rn-gemini1"]?.clean, true);
    assert.equal(ev.observed["rn-claude1"]?.clean, true); // observed too (its `git commit` call), but its commit makes it a writer
    assert.deepEqual(writers, ["rn-claude1"]);
    assert.deepEqual(writerFamiliesFromAgents(UNIT, runs, ev), ["claude"]);
    // Observed file change: an untracked file left in the worktree.
    writeFileSync(join(repo, "left.txt"), "x\n");
    ({ ev, writers } = await judge());
    assert.deepEqual(ev.observed["rn-gemini1"], { clean: false });
    assert.deepEqual(writers, ["rn-claude1", "rn-gemini1"]);
    rmSync(join(repo, "left.txt"));
    // A modified tracked file.
    writeFileSync(join(repo, "a.txt"), "changed\n");
    assert.deepEqual((await judge()).writers, ["rn-claude1", "rn-gemini1"]);
    git(repo, ["checkout", "-q", "--", "a.txt"]);
    assert.deepEqual((await judge()).writers, ["rn-claude1"]);
    // rn-1db3cb58c13a H1: a later commit backdated (git dates T0+1 min, inside claude's lifetime, before gemini's calls) is
    // still a move: the ref files' kernel mtimes are now, after gemini's calls.
    const before = git(repo, ["rev-parse", "HEAD"]);
    commitFile(repo, "b.txt", T0 + MIN);
    ({ ev, writers } = await judge());
    assert.ok(ev.observed["rn-gemini1"]?.lastMoveMs > T0 + 25 * MIN);
    assert.deepEqual(writers, ["rn-claude1", "rn-gemini1"]);
    git(repo, ["reset", "-q", "--hard", before], T0 + 5 * MIN);
    ageRefs(repo, T0 + 5 * MIN);
    // A HEAD move after its calls (a reset someone ran, its reflog entry dated after the calls): writer.
    git(repo, ["reset", "-q", "HEAD"], T0 + 24 * MIN);
    ageRefs(repo, T0 + 5 * MIN);
    assert.deepEqual((await judge()).writers, ["rn-claude1", "rn-gemini1"]);
    // Missing telemetry: no HEAD reflog -> no observation -> conservative.
    rmSync(join(repo, ".git", "logs", "HEAD"));
    ({ ev, writers } = await judge());
    assert.equal(ev.observed["rn-gemini1"], null);
    assert.deepEqual(writers, ["rn-claude1", "rn-gemini1"]);
  }),
);

test(
  "idea-2950 A: observation needs the run's cwd to be the logged cwd, the reviewed branch, a real git status, and a timed stash",
  withRepo(async ({ dir, repo }) => {
    git(repo, ["checkout", "-q", "-b", UNIT], T0 - 30 * MIN);
    const gemAct = { startMs: T0, endMs: T0 + MIN, writeMs: [T0 + 1000], effectMs: [], cwd: repo };
    const run1 = { id: "rn-gemini1", cwd: repo };
    const { observeRunWorktrees } = await import("../server/review-writer-evidence.mjs");
    const observe = (opts = {}, runs = [run1]) => observeRunWorktrees(runs, { "rn-gemini1": gemAct }, { branch: UNIT, ...opts }).then((o) => o["rn-gemini1"]);
    ageRefs(repo, T0 - 30 * MIN);
    assert.equal((await observe())?.clean, true);
    // No branch, or another branch than the worktree's: not the reviewed branch's worktree -> null.
    assert.equal(await observe({ branch: "" }), null);
    assert.equal(await observe({ branch: "master" }), null);
    // The agent-list cwd and the runner log's cwd disagree -> null.
    assert.equal(await observe({}, [{ ...run1, cwd: dir }]), null);
    // A git that prints nothing (not ls-files / status output) -> null, never "clean".
    assert.equal(await observe({ git: async () => "" }), null);
    assert.equal(await observe({ git: async () => null }), null);
    // A stash ref with no reflog cannot be timed -> null.
    writeFileSync(join(repo, ".git", "refs", "stash"), `${git(repo, ["rev-parse", "HEAD"])}\n`);
    assert.equal(await observe(), null);
  }),
);

test(
  "idea-2950 A r2 (rn-1db3cb58c13a H2): missing, empty, malformed or unreadable history is no observation",
  withRepo(async ({ repo }) => {
    git(repo, ["checkout", "-q", "-b", UNIT], T0 - 30 * MIN);
    commitFile(repo, "a.txt", T0 - 20 * MIN);
    const gemAct = { startMs: T0, endMs: T0 + MIN, writeMs: [T0 + 1000], effectMs: [], cwd: repo };
    const { observeRunWorktrees } = await import("../server/review-writer-evidence.mjs");
    const observe = async () => {
      ageRefs(repo, T0 - 20 * MIN);
      return (await observeRunWorktrees([{ id: "rn-gemini1", cwd: repo }], { "rn-gemini1": gemAct }, { branch: UNIT }))["rn-gemini1"];
    };
    const g = (...p) => join(repo, ".git", ...p);
    const keep = (file, fn) => async () => {
      const text = readFileSync(file, "utf8");
      try {
        await fn(text);
      } finally {
        writeFileSync(file, text);
      }
    };
    assert.equal((await observe())?.clean, true);
    // HEAD reflog: empty, malformed, or ending away from HEAD (a ref file written directly: no reflog entry).
    await keep(g("logs", "HEAD"), async (text) => {
      writeFileSync(g("logs", "HEAD"), "");
      assert.equal(await observe(), null, "empty HEAD reflog");
      writeFileSync(g("logs", "HEAD"), `${text}garbage line\n`);
      assert.equal(await observe(), null, "malformed HEAD reflog");
      // rn-4fffb33a146e M1: ids must be the repo's object id length (40 here); 41 or 64 hex is malformed even when the
      // entry ends at HEAD's value.
      const head = git(repo, ["rev-parse", "HEAD"]);
      for (const len of [41, 64]) {
        writeFileSync(g("logs", "HEAD"), `${text}${"0".repeat(len)} ${head} t <t@t> ${Math.floor(T0 / 1000)} +0000\tforged\n`);
        assert.equal(await observe(), null, `${len}-hex old id in a sha1 repo`);
      }
      writeFileSync(g("logs", "HEAD"), `${text}${"0".repeat(40)} ${head} t <t@t> ${Math.floor(T0 / 1000)} +0000\tok\n`);
      assert.equal((await observe())?.clean, true, "40-hex entry");
    })();
    assert.equal((await observe())?.clean, true);
    const head = git(repo, ["rev-parse", "HEAD"]);
    writeFileSync(g("refs", "heads", UNIT), `${git(repo, ["rev-parse", "HEAD~1"])}\n`);
    git(repo, ["reset", "-q", "--hard"]); // tree back in line with the moved ref
    assert.equal(git(repo, ["status", "--porcelain"]), "");
    assert.equal(await observe(), null, "unlogged HEAD / branch move");
    writeFileSync(g("refs", "heads", UNIT), `${head}\n`);
    git(repo, ["reset", "-q", "--hard"]);
    assert.equal((await observe())?.clean, true);
    // Branch reflog missing or empty.
    await keep(g("logs", "refs", "heads", UNIT), async () => {
      writeFileSync(g("logs", "refs", "heads", UNIT), "");
      assert.equal(await observe(), null, "empty branch reflog");
      rmSync(g("logs", "refs", "heads", UNIT));
      assert.equal(await observe(), null, "missing branch reflog");
    })();
    assert.equal((await observe())?.clean, true);
    // Stash: a reflog with no ref, a malformed / unreadable reflog for a ref.
    writeFileSync(g("logs", "refs", "stash"), "");
    assert.equal(await observe(), null, "stash reflog without a stash ref");
    rmSync(g("logs", "refs", "stash"));
    writeFileSync(join(repo, "a.txt"), "stashed\n");
    git(repo, ["stash", "push", "-q", "-m", "t"], T0 - 19 * MIN);
    assert.equal((await observe())?.clean, true, "a timed stash older than the calls");
    await keep(g("logs", "refs", "stash"), async (text) => {
      writeFileSync(g("logs", "refs", "stash"), `${text}not a reflog line\n`);
      assert.equal(await observe(), null, "malformed stash reflog");
      writeFileSync(g("logs", "refs", "stash"), "");
      assert.equal(await observe(), null, "empty stash reflog");
    })();
    if (process.getuid?.() !== 0) {
      const { chmodSync } = await import("node:fs");
      chmodSync(g("logs", "refs", "stash"), 0);
      try {
        assert.equal(await observe(), null, "unreadable stash reflog");
      } finally {
        chmodSync(g("logs", "refs", "stash"), 0o644);
      }
    }
    // A stash created and cleared after the calls (ref + reflog gone again): the refs/ dir mtimes moved.
    git(repo, ["stash", "clear"]);
    ageRefs(repo, T0 - 20 * MIN);
    const obs = (await observeRunWorktrees([{ id: "rn-gemini1", cwd: repo }], { "rn-gemini1": gemAct }, { branch: UNIT }))["rn-gemini1"];
    assert.equal(obs?.clean, true);
    writeFileSync(join(repo, "a.txt"), "stashed again\n");
    git(repo, ["stash", "push", "-q", "-m", "t2"], T0 - 19 * MIN);
    git(repo, ["stash", "clear"]);
    const after = (await observeRunWorktrees([{ id: "rn-gemini1", cwd: repo }], { "rn-gemini1": gemAct }, { branch: UNIT }))["rn-gemini1"];
    assert.ok(after === null || after.lastMoveMs > T0 + MIN, "a cleared stash is still a move");
    assert.equal(observedNoChangeSince(after, T0 + 1000), false);
  }),
);

test(
  "idea-2950 A r2 (rn-1db3cb58c13a H3): an assume-unchanged or skip-worktree entry hides edits: no observation",
  withRepo(async ({ repo }) => {
    git(repo, ["checkout", "-q", "-b", UNIT], T0 - 30 * MIN);
    commitFile(repo, "a.txt", T0 - 20 * MIN);
    const gemAct = { startMs: T0, endMs: T0 + MIN, writeMs: [T0 + 1000], effectMs: [], cwd: repo };
    const { observeRunWorktrees } = await import("../server/review-writer-evidence.mjs");
    const observe = async () => {
      ageRefs(repo, T0 - 20 * MIN);
      return (await observeRunWorktrees([{ id: "rn-gemini1", cwd: repo }], { "rn-gemini1": gemAct }, { branch: UNIT }))["rn-gemini1"];
    };
    assert.equal((await observe())?.clean, true);
    for (const flag of ["assume-unchanged", "skip-worktree"]) {
      git(repo, ["update-index", `--${flag}`, "a.txt"]);
      writeFileSync(join(repo, "a.txt"), "hidden edit\n");
      assert.equal(git(repo, ["status", "--porcelain"]), "", `${flag}: git status hides the edit`);
      assert.equal(await observe(), null, flag);
      git(repo, ["update-index", `--no-${flag}`, "a.txt"]);
      git(repo, ["checkout", "-q", "--", "a.txt"]);
      assert.equal((await observe())?.clean, true);
    }
    // rn-4fffb33a146e M2: the flag read and `git status` must see one index. A flag set (plus a hidden edit) after
    // ls-files but before status: status reads clean, the index stamp moved -> no observation.
    const race = (flag) => async (cwd, args) => {
      if (args.includes("status")) {
        git(repo, ["update-index", `--${flag}`, "a.txt"]);
        writeFileSync(join(repo, "a.txt"), "raced edit\n");
      }
      return defaultGit(cwd, args);
    };
    const passthrough = async (cwd, args) => defaultGit(cwd, args);
    const observeWith = async (gitFn) => {
      ageRefs(repo, T0 - 20 * MIN);
      return (await observeRunWorktrees([{ id: "rn-gemini1", cwd: repo }], { "rn-gemini1": gemAct }, { branch: UNIT, git: gitFn }))["rn-gemini1"];
    };
    assert.equal((await observeWith(passthrough))?.clean, true, "untouched index keeps its stamp");
    for (const flag of ["assume-unchanged", "skip-worktree"]) {
      assert.equal(await observeWith(race(flag)), null, `${flag} set between the reads`);
      git(repo, ["update-index", `--no-${flag}`, "a.txt"]);
      git(repo, ["checkout", "-q", "--", "a.txt"]);
      assert.equal((await observeWith(passthrough))?.clean, true);
    }
    // No index file: cannot stamp -> no observation.
    rmSync(join(repo, ".git", "index"));
    assert.equal(await observeWith(passthrough), null, "missing index");
    git(repo, ["reset", "-q"]);
  }),
);

test("idea-2950 A r2 (rn-1db3cb58c13a): Tier A (cumulativeWriters) ignores host observation: a maybe-only run still writes", async () => {
  // Claude committed; Gemini only ran a test runner afterwards (a "maybe" call). Below Tier A a clean observation clears it;
  // the Tier A cumulative record never takes one, even when a caller hands an observer in.
  const commits = [commit("c1", T0 + 5 * MIN)];
  const gem = { ...GEMINI, status: "closed" };
  const activity = { "rn-claude1": act2(T0, T0 + 10 * MIN, [], [T0 + 4 * MIN]), "rn-gemini1": act2(T0 + 20 * MIN, T0 + 25 * MIN, [T0 + 21 * MIN]) };
  const observed = { "rn-gemini1": { clean: true, lastMoveMs: -Infinity }, "rn-claude1": { clean: true, lastMoveMs: -Infinity } };
  assert.deepEqual(ids(writerRunsByEvidence([CLAUDE, gem], { commits, activity, observed })), ["rn-claude1"]); // non-Tier-A path
  let asked = 0;
  const tierA = await cumulativeWriters({
    labels: {}, cwd: CWD, branches: [UNIT], agents: [CLAUDE, gem], commits, activityFor: async () => activity,
    observedFor: async () => { asked++; return observed; }, describeUnexplained: async () => "",
  });
  assert.deepEqual(tierA.families, ["claude", "gemini"]);
  assert.equal(asked, 0);
  // review-risk.mjs (Review admission + vs verdict at Tier A) wires no observation in.
  const risk = readFileSync(new URL("../server/review-risk.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(risk, /observe|observedFor/);
});

test("idea-2990: inspectReview elevateOnPaths=false skips path elevation on FF-landed tips but still enforces explicit Tier A", withRepo(async ({ repo, root }) => {
  const tip = commitFile(repo, "auth.ts", T0 + 5 * MIN);
  git(repo, ["update-ref", "refs/remotes/origin/master", tip]);
  const labels = { stakes: "normal", reviewRange: `${root}..${tip}` };
  // Default (code Review): elevates on path risk and refuses missing full branch base.
  await assert.rejects(inspectReview(repo, labels), /verifiable full branch base/);
  // UX Review (elevateOnPaths=false) at normal stakes: does not elevate on path risk, preserves tip.
  const ux = await inspectReview(repo, labels, "", { elevateOnPaths: false });
  assert.equal(ux.elevated, false);
  assert.equal(ux.stakes, "normal");
  assert.equal(ux.base, root); // idea-3148: a review-range base on origin is honoured when no fork can be proved
  assert.equal(ux.tip, tip);
  // Explicit Tier A stakes or vs.min-stakes still require a verifiable full branch base even when elevateOnPaths=false.
  await assert.rejects(inspectReview(repo, { ...labels, stakes: "tierA-security" }, "", { elevateOnPaths: false }), /verifiable full branch base/);
  await assert.rejects(inspectReview(repo, { ...labels, "vs.min-stakes": "tierA-invariant" }, "", { elevateOnPaths: false }), /verifiable full branch base/);
  await assert.rejects(inspectReview(repo, { ...labels, "vs.min-stakes": "bogus" }, "", { elevateOnPaths: false }), /Invalid vs\.min-stakes/);
}));

// idea-3148 (cause idea-3370): f8574e348 landed as the side parent of 548d661f1, which reached master only as the SECOND
// parent of the lane catch-up merge 7e6cd3010, then fast-forwarded. `--ancestry-path --first-parent` found no landing.
function secondParentLanding(repo, root, { tierAFirst = false } = {}) {
  const m1 = commitFile(repo, "m1.txt", T0);
  git(repo, ["checkout", "-q", "-b", "lane", m1]);
  commitFile(repo, "l1.txt", T0 + 1 * MIN);
  git(repo, ["checkout", "-q", "-b", "feat", m1]);
  const f1 = commitFile(repo, tierAFirst ? "auth.ts" : "f1.txt", T0 + 2 * MIN);
  const f2 = commitFile(repo, "f2.txt", T0 + 3 * MIN);
  git(repo, ["checkout", "-q", "master"]);
  git(repo, ["merge", "-q", "--no-ff", "--no-edit", "feat"], T0 + 4 * MIN); // the landing merge (548d661f1)
  const landing = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["checkout", "-q", "lane"]);
  git(repo, ["merge", "-q", "--no-ff", "--no-edit", "master"], T0 + 5 * MIN); // lane catch-up (7e6cd3010)
  const catchUp = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["checkout", "-q", "master"]);
  git(repo, ["merge", "-q", "--ff-only", "lane"]); // fast-forwarded: master's first parents now run through the lane
  git(repo, ["update-ref", "refs/remotes/origin/master", catchUp]);
  git(repo, ["checkout", "-q", "--detach", f2]);
  return { root, m1, f1, f2, landing, catchUp };
}

test("idea-3148: a tip landed through a fast-forwarded catch-up merge's side parent gets its fork as base", withRepo(async ({ repo, root }) => {
  const { m1, f1, f2, landing, catchUp } = secondParentLanding(repo, root);
  assert.equal(git(repo, ["rev-parse", `${catchUp}^2`]), landing);
  // The pre-fix walk: no first-parent ancestry path from the tip.
  assert.equal(git(repo, ["rev-list", "--ancestry-path", "--first-parent", `${f2}..origin/master`]), "");
  const normal = await inspectReview(repo, { stakes: "normal" });
  assert.deepEqual([normal.base, normal.elevated, normal.range], [m1, false, [`${m1}..${f2}`]]);
  // A post-merge delta review: a review-range base on origin newer than the fork is honoured at normal stakes.
  const delta = await inspectReview(repo, { stakes: "normal", reviewRange: `${f1}..${f2}` });
  assert.deepEqual([delta.base, delta.elevated, delta.range], [f1, false, [`${f1}..${f2}`]]);
  // A base older than the fork never widens past the proved fork; one off the tip's history is unverifiable.
  assert.equal((await inspectReview(repo, { stakes: "normal", reviewRange: `${root}..${f2}` })).base, m1);
  const off = git(repo, ["rev-parse", "lane~1"]);
  await assert.rejects(inspectReview(repo, { stakes: "tierA-invariant", reviewRange: `${off}..${f2}` }), /verifiable full branch base/);
  // Explicit Tier A gets the full proved base.
  const tierA = await inspectReview(repo, { stakes: "tierA-invariant" });
  assert.deepEqual([tierA.base, tierA.elevated], [m1, true]);
}));

test("idea-3148: a review-range base never shrinks a Tier A range; unprovable Tier A forks still fail closed", withRepo(async ({ repo, root }) => {
  const { m1, f1, f2 } = secondParentLanding(repo, root, { tierAFirst: true });
  // auth.ts (f1) is in the proved fork..tip range: the whole range is Tier A and the reviewer gets the full base.
  const full = await inspectReview(repo, { stakes: "normal" });
  assert.deepEqual([full.base, full.elevated], [m1, true]);
  // A label base after the Tier A commit would hide it: refused, never narrowed.
  await assert.rejects(inspectReview(repo, { stakes: "normal", reviewRange: `${f1}..${f2}` }), /narrows the proved fork/);
  await assert.rejects(inspectReview(repo, { stakes: "normal", "review-base": f1 }), /narrows the proved fork/);
  // `vs verdict` (expectedTip) judges a stamped base the same way.
  await assert.rejects(inspectReview(repo, { stakes: "normal", "vs.review-base": f1 }, f2), /narrows the proved fork/);
}));

test("idea-3148: no provable fork (linear landing): label range judged only at admission; Tier A and verdict fail closed", withRepo(async ({ repo, root }) => {
  commitFile(repo, "auth.ts", T0);
  const safe = commitFile(repo, "a.txt", T0 + 1 * MIN);
  const tip = commitFile(repo, "b.txt", T0 + 2 * MIN);
  git(repo, ["update-ref", "refs/remotes/origin/master", tip]);
  // idea-2719 / idea-3175: at tip === origin/master with no range, admission returns the non-code scope;
  // expectedTip (verdict) still runs the whole-history scan and refuses.
  const atHead = await inspectReview(repo, { stakes: "normal" });
  assert.deepEqual([atHead.nonCode, atHead.base, atHead.tip, atHead.elevated], [true, "", "", false]);
  await assert.rejects(inspectReview(repo, { stakes: "normal" }, tip), /verifiable full branch base/);
  // The label range (both ends on origin) holds no Tier A path: admitted at normal stakes with that base.
  const delta = await inspectReview(repo, { stakes: "normal", reviewRange: `${safe}..${tip}` });
  assert.deepEqual([delta.base, delta.elevated, delta.range], [safe, false, [`${safe}..${tip}`]]);
  // A label range that holds the Tier A commit, explicit Tier A stakes, or a verdict check: no verifiable base.
  await assert.rejects(inspectReview(repo, { stakes: "normal", reviewRange: `${root}..${tip}` }), /verifiable full branch base/);
  await assert.rejects(inspectReview(repo, { stakes: "tierA-security", reviewRange: `${safe}..${tip}` }), /verifiable full branch base/);
  await assert.rejects(inspectReview(repo, { stakes: "normal", "vs.review-base": safe }, tip), /verifiable full branch base/);
  // Once origin/master moves past tip (tip !== upstream), whole-history scan finds auth.ts and refuses admission too.
  const later = commitFile(repo, "c.txt", T0 + 3 * MIN);
  git(repo, ["update-ref", "refs/remotes/origin/master", later]);
  git(repo, ["checkout", "-q", tip]);
  await assert.rejects(inspectReview(repo, { stakes: "normal" }), /verifiable full branch base/);
}));

// idea-3379 (owner rule ny-4313066e, Hub54 12-22): `vs verdict` accepts a binding same-family Tier A review only when the
// server re-derives requiresIndependent=false for the tip AND the hook-only claude-cross stamp records mode=self|cross for
// this reviewer family/model/branch/tip. tierA-security (caller, vs.min-stakes or path floor) keeps the independence refusal.
const claudeReviewer = async (repo, tip, agents, { model = "claude-opus-5-5", mode = "self", stamp = {}, labels: extra = {} } = {}) => {
  const labels = { branch: UNIT, ...extra };
  const review = await inspectReview(repo, labels);
  const writers = await promiseWriters(repo, labels, review, agents);
  const cross = claudeCrossLabelText({ family: "claude", reviewer: claudeModelKeyOf(model), mode, model, writers: ["opus"],
    scope: "branch", branch: UNIT, tip, ...stamp });
  return { review, reviewer: { ...run("rn-claude-rev", "claude", model), cwd: repo,
    labels: { ...extra, ...reviewStamp(review, writers), [CLAUDE_CROSS_LABEL]: cross } } };
};
const INDEPENDENT = /reviewer-ineligible=claude Tier A requires an independent reviewer/;

test("idea-3379: a tierA-invariant same-family review stamped mode=self|cross passes vs verdict; a forged/mismatched stamp fails", async () => {
  await withRepo(async ({ repo, root }) => {
    git(repo, ["update-ref", "refs/remotes/origin/master", root]);
    git(repo, ["checkout", "-q", "-b", UNIT]);
    const tip = commitFile(repo, "storage.ts", T0 + 5 * MIN);
    const agents = [{ ...CLAUDE, cwd: repo, createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0 + 9 * MIN).toISOString() }];
    const self = await claudeReviewer(repo, tip, agents);
    assert.deepEqual([self.review.stakes, self.review.requiresIndependent], ["tierA-invariant", false]);
    await verifyReview(repo, tip, self.reviewer, async () => agents);
    const cross = await claudeReviewer(repo, tip, agents, { model: "claude-sonnet-5-5", mode: "cross" });
    await verifyReview(repo, tip, cross.reviewer, async () => agents);
    // No stamp, or a stamp for another tip, branch, model, family or mode, fails closed.
    const { [CLAUDE_CROSS_LABEL]: _drop, ...unstamped } = self.reviewer.labels;
    await assert.rejects(verifyReview(repo, tip, { ...self.reviewer, labels: unstamped }, async () => agents), INDEPENDENT);
    for (const stamp of [{ tip: "0".repeat(40) }, { tip: "" }, { branch: "other" }, { model: "claude-sonnet-5-5" }, { family: "codex" }]) {
      const bad = await claudeReviewer(repo, tip, agents, { stamp });
      await assert.rejects(verifyReview(repo, tip, bad.reviewer, async () => agents), INDEPENDENT, JSON.stringify(stamp));
    }
    const waivedNoAudit = await claudeReviewer(repo, tip, agents, { mode: "waived" });
    await assert.rejects(verifyReview(repo, tip, waivedNoAudit.reviewer, async () => agents), /Unverified Tier A review waiver/);
    // Mixed writers (a second family stamped at admission) still need an independent reviewer.
    const mixed = { ...self.reviewer, labels: { ...self.reviewer.labels, "vs.review-writers": "claude+gemini" } };
    await assert.rejects(verifyReview(repo, tip, mixed, async () => agents), INDEPENDENT);
    // vs.min-stakes=tierA-security on the same tierA-invariant paths: independence again.
    const floored = await claudeReviewer(repo, tip, agents, { labels: { stakes: "tierA-security", "vs.min-stakes": "tierA-security" } });
    assert.equal(floored.review.requiresIndependent, true);
    await assert.rejects(verifyReview(repo, tip, floored.reviewer, async () => agents), INDEPENDENT);
  })();
});

test("idea-3379: a tierA-security same-family review fails vs verdict, also when the spawn said tierA-invariant over a security path floor", withRepo(async ({ repo, root }) => {
  git(repo, ["update-ref", "refs/remotes/origin/master", root]);
  git(repo, ["checkout", "-q", "-b", UNIT]);
  const tip = commitFile(repo, "auth.ts", T0 + 5 * MIN);
  const agents = [{ ...CLAUDE, cwd: repo, labels: { ...CLAUDE.labels, stakes: "tierA-security" },
    createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0 + 9 * MIN).toISOString() }];
  const sec = await claudeReviewer(repo, tip, agents);
  assert.deepEqual([sec.review.stakes, sec.review.requiresIndependent], ["tierA-security", true]);
  await assert.rejects(verifyReview(repo, tip, sec.reviewer, async () => agents), INDEPENDENT);
  // The spawn said stakes=tierA-invariant; the path floor wins (stamped stakes must match the server's).
  const inv = await claudeReviewer(repo, tip, agents, { labels: { stakes: "tierA-invariant" } });
  assert.equal(inv.review.stakes, "tierA-security");
  const invAgent = { ...inv.reviewer, labels: { ...inv.reviewer.labels, stakes: "tierA-invariant" } };
  await assert.rejects(verifyReview(repo, tip, invAgent, async () => agents), /requires stakes=tierA-security/);
  // And an independent (Gemini) reviewer still passes the same tip.
  await verifyReview(repo, tip, { ...GEMINI, labels: { ...sec.reviewer.labels } }, async () => agents);
}));

// ---- idea-3162 / idea-3148: labels.reviewRange narrows Tier A admission only under the allowlist rule

const windowRun = (base, cwd, fromMs, toMs, extra = {}) => ({ ...base, cwd, createdAt: new Date(fromMs).toISOString(),
  updatedAt: new Date(toMs).toISOString(), ...extra });

/** Round 1 has no writer run (unknown provenance); the fix delta is Claude's. origin/master = root. */
function fixDeltaRepo(repo) {
  git(repo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
  const root = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["checkout", "-q", "-b", UNIT]);
  const round1 = commitFile(repo, "storage.ts", T0);
  const fix = commitFile(repo, "storage.ts", T0 + 30 * MIN);
  return { round1, fix, root, claude: windowRun(CLAUDE, repo, T0 + 25 * MIN, T0 + 35 * MIN) };
}

/** idea-3177: a delta narrows only on a recorded PASS of its base for this branch, reviewed from the fork. */
async function withBasePass(repo, opts, fn) {
  recordVerdict(repo, { branch: UNIT, ...opts });
  try {
    return await fn();
  } finally {
    clearVerdicts();
  }
}

test("idea-3146/3162 (a): a fix-delta reviewRange skips commits at or below its base", withRepo(async ({ repo }) => {
  const { round1, fix, root, claude } = fixDeltaRepo(repo);
  const full = { branch: UNIT };
  await assert.rejects(promiseWriters(repo, full, await inspectReview(repo, full), [claude]), /Unexplained Tier A/);
  const labels = { branch: UNIT, reviewRange: `${round1}..HEAD` };
  const review = await withBasePass(repo, { tip: round1, base: root }, () => inspectReview(repo, labels));
  assert.equal(review.narrowed, true);
  assert.equal(review.base, round1);
  assert.equal(review.tip, fix);
  assert.deepEqual(review.range, [`${round1}..${fix}`]);
  assert.equal(review.elevated, true);
  const writers = await promiseWriters(repo, labels, review, [claude]);
  assert.deepEqual(writers, ["claude"]);
  // The delta stamp keeps its range label: vs verdict never takes it as a full-promise attestation.
  await assert.rejects(verifyReview(repo, fix, { ...GEMINI, labels: { ...reviewStamp(review, writers), reviewRange: labels.reviewRange } },
    async () => [claude]), /full-promise/);
}));

test("idea-3162: a reviewRange equal to the full branch is not narrowed (full-promise stamp unchanged)", withRepo(async ({ repo, root }) => {
  const { claude } = fixDeltaRepo(repo);
  const review = await inspectReview(repo, { branch: UNIT, reviewRange: `${root}..HEAD` });
  assert.equal(review.narrowed, undefined);
  assert.equal(review.base, root);
  await assert.rejects(promiseWriters(repo, { branch: UNIT }, review, [claude]), /Unexplained Tier A/);
}));

test("idea-3162: an unknown-provenance commit inside the range still refuses", withRepo(async ({ repo }) => {
  const { round1, root, claude } = fixDeltaRepo(repo);
  const unowned = commitFile(repo, "unowned.txt", T0 + 60 * MIN);
  const labels = { branch: UNIT, reviewRange: `${round1}..HEAD` };
  const review = await withBasePass(repo, { tip: round1, base: root }, () => inspectReview(repo, labels));
  assert.equal(review.narrowed, true);
  await assert.rejects(promiseWriters(repo, labels, review, [claude]), error =>
    /Unexplained Tier A/.test(error.message) && error.message.includes(unowned.slice(0, 8)));
}));

test("idea-3162: a base that is not an ancestor of the tip keeps the full-branch scope", withRepo(async ({ repo, root }) => {
  const { claude } = fixDeltaRepo(repo);
  git(repo, ["checkout", "-q", "-b", "side", root]);
  const side = commitFile(repo, "side.txt", T0 + 5 * MIN);
  git(repo, ["checkout", "-q", UNIT]);
  for (const reviewRange of [`${side}..HEAD`, `${side}`]) {
    const labels = { branch: UNIT, reviewRange };
    const review = await inspectReview(repo, labels);
    assert.equal(review.narrowed, undefined, reviewRange);
    assert.equal(review.base, root);
    await assert.rejects(promiseWriters(repo, labels, review, [claude]), /Unexplained Tier A/);
  }
}));

test("idea-3162: a tip that is neither the branch tip nor on origin/master keeps the full-branch scope", withRepo(async ({ repo, root }) => {
  const { round1, fix, claude } = fixDeltaRepo(repo);
  const later = commitFile(repo, "storage.ts", T0 + 40 * MIN);
  // `fix` is an older branch commit (not the tip, not on origin).
  for (const labels of [{ branch: UNIT, reviewRange: `${round1}..${fix}` }, { branch: UNIT, "review-range": `${root}..${round1}` }]) {
    const review = await inspectReview(repo, labels);
    assert.equal(review.narrowed, undefined);
    assert.equal(review.tip, later);
    assert.equal(review.base, root);
    await assert.rejects(promiseWriters(repo, labels, review, [claude]), /Unexplained Tier A/);
  }
}));

test("idea-3162: aliases that disagree, unsafe refs, unresolvable ends and empty ranges keep the full scope", withRepo(async ({ repo, root }) => {
  const { round1 } = fixDeltaRepo(repo);
  for (const extra of [
    { reviewRange: `${round1}..HEAD`, reviewBase: root },
    { reviewRange: `${round1}..HEAD..HEAD` },
    { reviewRange: "nope..HEAD" },
    { reviewRange: `${round1}..nope` },
    { reviewRange: "HEAD..HEAD" },
    { reviewRange: "$(id)..HEAD" },
  ]) {
    const review = await inspectReview(repo, { branch: UNIT, ...extra });
    assert.equal(review.narrowed, undefined, JSON.stringify(extra));
    assert.equal(review.base, root);
  }
}));

// ---- idea-3177: a delta narrows the writer scope only when its base has a binding PASS on this branch from the fork

/** Gemini wrote round 1 (fork..round1); Claude the fix delta. */
function geminiRoundRepo(repo) {
  const out = fixDeltaRepo(repo);
  return { ...out, gemini: windowRun(GEMINI, repo, T0 - 5 * MIN, T0 + 5 * MIN) };
}

test("idea-3177: a delta whose base has its own PASS on this branch narrows; its writers are the delta's only", withRepo(async ({ repo }) => {
  const { round1, fix, root, claude, gemini } = geminiRoundRepo(repo);
  const labels = { branch: UNIT, reviewRange: `${round1}..HEAD` };
  const full = await inspectReview(repo, labels);
  assert.deepEqual([full.narrowed, full.base], [undefined, root]);
  assert.deepEqual(await promiseWriters(repo, labels, full, [claude, gemini]), ["claude", "gemini"]);
  // Round 1 (Gemini's) stays in the full scope: Claude's run alone cannot explain it.
  await assert.rejects(promiseWriters(repo, labels, full, [claude]), /Unexplained Tier A/);
  await withBasePass(repo, { tip: round1, base: root }, async () => {
    const review = await inspectReview(repo, labels);
    assert.deepEqual([review.narrowed, review.base, review.tip], [true, round1, fix]);
    assert.deepEqual(await promiseWriters(repo, labels, review, [claude]), ["claude"]);
  });
  // The PASS line may name the range itself instead of a stamped base.
  await withBasePass(repo, { tip: round1, line: `PASS 0/0/0 ${root.slice(0, 9)}..${round1}` }, async () => {
    assert.equal((await inspectReview(repo, labels)).narrowed, true);
  });
}));

test("idea-3177: no PASS, a later FAIL, another branch, another tip, a narrower or unreadable base: the full range", withRepo(async ({ repo }) => {
  const { round1, fix, root, claude, gemini } = geminiRoundRepo(repo);
  const labels = { branch: UNIT, reviewRange: `${round1}..HEAD` };
  const fullScope = async (why) => {
    const review = await inspectReview(repo, labels);
    assert.deepEqual([review.narrowed, review.base, review.range], [undefined, root, [`${root}..${fix}`]], why);
    assert.deepEqual(await promiseWriters(repo, labels, review, [claude, gemini]), ["claude", "gemini"], why);
  };
  await fullScope("no PASS on record");
  const t = (min) => new Date(T0 + min * MIN).toISOString();
  recordVerdict(repo, { tip: round1, branch: UNIT, base: root, ts: t(1) });
  recordVerdict(repo, { tip: round1, branch: UNIT, base: root, verdict: "FAIL", ts: t(2), reviewer: "rn-later" });
  try { await fullScope("a FAIL newer than the PASS"); } finally { clearVerdicts(); }
  await withBasePass(repo, { tip: round1, branch: "other-branch", base: root }, () => fullScope("PASS for another branch"));
  await withBasePass(repo, { tip: fix, base: root }, () => fullScope("PASS on another tip"));
  await withBasePass(repo, { tip: round1 }, () => fullScope("PASS with no reviewed base"));
  await withBasePass(repo, { tip: round1, base: round1 }, () => fullScope("PASS reviewed from its own tip"));
  // Another commit between fork and round 1 that the base PASS (reviewed from that commit) never covered.
  const narrower = withRepo(async ({ repo: r2 }) => {
    git(r2, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
    const fork = git(r2, ["rev-parse", "HEAD"]);
    git(r2, ["checkout", "-q", "-b", UNIT]);
    const early = commitFile(r2, "auth.ts", T0 - 10 * MIN);
    const mid = commitFile(r2, "storage.ts", T0);
    commitFile(r2, "storage.ts", T0 + 30 * MIN);
    const l2 = { branch: UNIT, reviewRange: `${mid}..HEAD` };
    await withBasePass(r2, { tip: mid, base: early }, async () => {
      const review = await inspectReview(r2, l2);
      assert.deepEqual([review.narrowed, review.base], [undefined, fork]);
    });
    await withBasePass(r2, { tip: mid, base: fork }, async () => assert.equal((await inspectReview(r2, l2)).narrowed, true));
    // `early` lands: a PASS reviewed from the older fork (an ancestor of today's fork, same base tip) still covers it.
    git(r2, ["update-ref", "refs/remotes/origin/master", early]);
    await withBasePass(r2, { tip: mid, base: fork }, async () => assert.equal((await inspectReview(r2, l2)).narrowed, true));
  });
  await narrower();
}));

test("idea-3177: admission and verifyReview agree: verifyReview keeps the full range, a narrowed delta never attests the tip", withRepo(async ({ repo }) => {
  const { round1, fix, root, claude, gemini } = geminiRoundRepo(repo);
  const agents = [claude, gemini];
  const labels = { branch: UNIT, reviewRange: `${round1}..HEAD` };
  const full = await inspectReview(repo, { branch: UNIT });
  const writers = await promiseWriters(repo, { branch: UNIT }, full, agents);
  assert.deepEqual(writers, ["claude", "gemini"]);
  // No base PASS: admission's scope is verifyReview's scope (the same base and range), so the same writers bind both.
  const admitted = await inspectReview(repo, labels);
  const verified = await inspectReview(repo, { "vs.review-branch": UNIT, branch: UNIT }, fix);
  assert.deepEqual([admitted.base, admitted.range], [verified.base, verified.range]);
  const codex = { ...CLAUDE, id: "rn-codex1", provider: "codex", model: "gpt-6.2-sol" };
  await verifyReview(repo, fix, { ...codex, labels: reviewStamp(full, writers) }, async () => agents);
  await assert.rejects(verifyReview(repo, fix, { ...GEMINI, labels: reviewStamp(full, writers) }, async () => agents),
    /reviewer-ineligible=gemini/);
  await withBasePass(repo, { tip: round1, base: root }, async () => {
    // With the base PASS admission narrows to Claude's delta, but verifyReview still rechecks the full range and every writer:
    // the delta stamp never attests the tip, and Gemini (a writer of the base) is still no full-promise reviewer.
    const delta = await inspectReview(repo, labels);
    assert.equal(delta.narrowed, true);
    const deltaWriters = await promiseWriters(repo, labels, delta, [claude]);
    assert.deepEqual(deltaWriters, ["claude"]);
    const again = await inspectReview(repo, { "vs.review-branch": UNIT, branch: UNIT }, fix);
    assert.deepEqual([again.base, again.range], [verified.base, verified.range]);
    await assert.rejects(verifyReview(repo, fix, { ...GEMINI, labels: { ...reviewStamp(delta, deltaWriters), reviewRange: labels.reviewRange } },
      async () => agents), /full-promise/);
    await assert.rejects(verifyReview(repo, fix, { ...GEMINI, labels: reviewStamp(delta, deltaWriters) }, async () => agents), /full-promise/);
    await assert.rejects(verifyReview(repo, fix, { ...GEMINI, labels: reviewStamp(full, writers) }, async () => agents),
      /reviewer-ineligible=gemini/);
  });
}));

test("idea-3177: a reviewer's runner record verdict carries its stamped branch and reviewed base", async () => {
  const { runnerRecordVerdict } = await import("../server/verdict.mjs");
  const tip = "a".repeat(40);
  const agent = { id: "rn-r", provider: "codex", model: "gpt-6", title: "Review",
    labels: { profile: "Review", "vs.review-branch": UNIT, "vs.review-base": "B".repeat(40), "vs.review-tip": tip } };
  const v = runnerRecordVerdict({ agent, lastMessage: `PASS 0/0/0 ${tip}`, tip });
  assert.deepEqual([v?.verdict, v?.branch, v?.reviewBase], ["PASS", UNIT, "b".repeat(40)]);
  const bare = runnerRecordVerdict({ agent: { ...agent, labels: { profile: "Review" } }, lastMessage: `PASS 0/0/0 ${tip}`, tip });
  assert.deepEqual([bare?.verdict, "branch" in bare, "reviewBase" in bare], ["PASS", false, false]);
});

/** A Claude unit merged into master (--no-ff) and pushed: origin/master = the merge. */
function postMergeRepo(repo, root) {
  git(repo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
  git(repo, ["checkout", "-q", "-b", UNIT]);
  const fix = commitFile(repo, "storage.ts", T0 + 30 * MIN);
  git(repo, ["checkout", "-q", "master"]);
  git(repo, ["merge", "-q", "--no-ff", "--no-edit", UNIT], T0 + 40 * MIN);
  const merge = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/master", merge]);
  return { fix, merge, base: root };
}

// Merge u3 (master a24c10305 wins on landed tips): a landed Tier A range is never narrowed by a label, in any cwd.
test("idea-3148 (b): a post-merge Tier A delta with both ends on origin fails closed in any cwd", withRepo(async ({ repo, root }) => {
  const { fix, merge, base } = postMergeRepo(repo, root);
  await assert.rejects(inspectReview(repo, { stakes: "tierA-invariant" }), /verifiable full branch base/);
  await assert.rejects(inspectReview(repo, { reviewRange: `${base}..${merge}` }), /verifiable full branch base/);
  // From the unit checkout the label base is the proved fork: the full promise, not a delta.
  git(repo, ["checkout", "-q", UNIT]);
  const full = await inspectReview(repo, { reviewRange: `${base}..${merge}` });
  assert.deepEqual([full.narrowed, full.elevated, full.base, full.range], [undefined, true, base, [`${base}..${fix}`]]);
}));

test("idea-3148: a post-merge merge committer needs provenance; a reviewer-family merge committer is a writer",
  withRepo(async ({ repo, root }) => {
    const { merge, base } = postMergeRepo(repo, root);
    // Merge u3: a landed tip never narrows (a24c10305), so the merge commit cannot hide in a delta: admission fails closed.
    await assert.rejects(inspectReview(repo, { reviewRange: `${base}..${merge}` }), /verifiable full branch base/);
    // An unlanded unit tip with a merge in its delta: the merge commit needs its own writer run.
    git(repo, ["update-ref", "refs/remotes/origin/master", base]);
    git(repo, ["checkout", "-q", "-b", "u3-land", merge]);
    const after = commitFile(repo, "notes.txt", T0 + 50 * MIN);
    const labels = { branch: "u3-land", reviewRange: `${base}..${after}` };
    const review = await inspectReview(repo, labels);
    assert.deepEqual([review.base, review.tip], [base, after]);
    const claude = windowRun(CLAUDE, repo, T0 + 25 * MIN, T0 + 35 * MIN); // wrote the fix, not the merge or notes
    await assert.rejects(promiseWriters(repo, labels, review, [claude]), /Unexplained Tier A/);
    const gemini = windowRun(GEMINI, repo, T0 + 39 * MIN, T0 + 55 * MIN);
    assert.deepEqual(await promiseWriters(repo, labels, review, [claude, gemini]), ["claude", "gemini"]);
  }));

test("rn-3e2c7f16c1ab H2: a landed endpoint never stands in for a live branch with later unlanded commits", withRepo(async ({ repo, root }) => {
  const { merge, base } = postMergeRepo(repo, root);
  git(repo, ["checkout", "-q", UNIT]);
  const later = commitFile(repo, "auth.ts", T0 + 60 * MIN);
  const claude = windowRun(CLAUDE, repo, T0 + 25 * MIN, T0 + 45 * MIN); // no run explains `later`
  const labels = { branch: UNIT, reviewRange: `${base}..${merge}` };
  const review = await inspectReview(repo, labels);
  assert.equal(review.narrowed, undefined);
  assert.equal(review.tip, later);
  assert.notEqual(review.base, base);
  assert.equal(review.elevated, true);
  await assert.rejects(promiseWriters(repo, labels, review, [claude]), error =>
    /Unexplained Tier A/.test(error.message) && error.message.includes(later.slice(0, 8)));
  // A landed endpoint never narrows (a24c10305 landed-tip rules): once everything lands the unit tip gets its full scope.
  git(repo, ["checkout", "-q", "master"]);
  git(repo, ["merge", "-q", "--no-ff", "--no-edit", UNIT], T0 + 70 * MIN);
  const merge2 = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/master", merge2]);
  git(repo, ["checkout", "-q", UNIT]);
  const landed = await inspectReview(repo, { branch: UNIT, reviewRange: `${base}..${merge2}` });
  assert.deepEqual([landed.narrowed, landed.tip, landed.elevated], [undefined, later, true]);
}));

// ---- rn-6bb883c49166 H1: a narrowed delta classifies the whole branch, and fails closed without a fork

test("rn-6bb883c49166 H1 (a): an earlier auth commit + a later docs-only delta stays Tier A", withRepo(async ({ repo }) => {
  git(repo, ["checkout", "-q", "-b", UNIT]);
  const auth = commitFile(repo, "auth.ts", T0);
  commitFile(repo, "NOTES.md", T0 + 30 * MIN);
  const labels = { branch: UNIT, stakes: "normal", reviewRange: `${auth}..HEAD` };
  // No mainline at all: no fork can be resolved. The delta alone is docs-only.
  git(repo, ["branch", "-q", "-D", "master"]);
  assert.equal((await reviewScope(repo, git(repo, ["rev-parse", "HEAD"]))).base, "");
  // idea-3177: with no fork no base PASS can cover the branch up to the delta base, so it is not narrowed; the whole-history
  // scan still elevates (the throw below is the elevated no-fork refusal), even with a recorded PASS on `auth`.
  await withBasePass(repo, { tip: auth, base: `${auth}~1` }, () =>
    assert.rejects(inspectReview(repo, labels), /verifiable full branch base/));
  git(repo, ["update-ref", "refs/remotes/origin/master", `${auth}~1`]);
  const fork = git(repo, ["rev-parse", `${auth}~1`]);
  const withFork = await withBasePass(repo, { tip: auth, base: fork }, () => inspectReview(repo, labels));
  assert.deepEqual([withFork.narrowed, withFork.elevated], [true, true]);
  assert.notEqual(withFork.stakes, "normal");
}));

// idea-3791 (Hub73 12-25, e4d3aad95 after 1d62d6084 landed): a finished Tier A review stamped base B..tip must stay valid once
// part of B..tip lands on origin/master (today's base moves forward), as long as the tip is identical. A narrower stamp
// (base after today's base) is still refused.
test("idea-3791: a stamped base that is an ancestor of today's base, same tip, still verifies; narrower never does", withRepo(async ({ repo, root }) => {
  git(repo, ["update-ref", "refs/remotes/origin/master", root]);
  git(repo, ["checkout", "-q", "-b", UNIT]);
  const first = commitFile(repo, "auth.ts", T0);
  const second = commitFile(repo, "storage.ts", T0 + MIN);
  const tip = commitFile(repo, "tip.txt", T0 + 2 * MIN);
  const agents = [{ ...CLAUDE, cwd: repo, createdAt: new Date(T0 - MIN).toISOString(), updatedAt: new Date(T0 + 3 * MIN).toISOString() }];
  const labels = { branch: UNIT };
  const review = await inspectReview(repo, labels);
  assert.equal(review.base, root);
  const writers = await promiseWriters(repo, labels, review, agents);
  const reviewer = { ...GEMINI, labels: reviewStamp(review, writers) };
  await verifyReview(repo, tip, reviewer, async () => agents);
  // `first` lands upstream: today's base is `first`, the stamp still says `root`.
  git(repo, ["update-ref", "refs/remotes/origin/master", first]);
  assert.equal((await inspectReview(repo, { ...labels, "vs.review-base": root }, tip)).base, first);
  await verifyReview(repo, tip, reviewer, async () => agents);
  // A narrower stamp (base after today's base) is refused, and so is a stamp for another tip.
  const narrow = { ...reviewer, labels: { ...reviewer.labels, "vs.review-base": second } };
  await assert.rejects(verifyReview(repo, tip, narrow, async () => agents), /full-promise|verifiable full branch base|narrows/);
  const later = commitFile(repo, "later.txt", T0 + 4 * MIN);
  await assert.rejects(verifyReview(repo, later, reviewer, async () => agents), /full-promise/);
  // A base that is not an ancestor of today's base (off the branch) is refused.
  git(repo, ["checkout", "-q", "-b", "off", root]);
  const off = commitFile(repo, "off.txt", T0 + 5 * MIN);
  git(repo, ["checkout", "-q", UNIT]);
  const offStamp = { ...reviewer, labels: { ...reviewer.labels, "vs.review-base": off } };
  await assert.rejects(verifyReview(repo, tip, offStamp, async () => agents), /full-promise|verifiable full branch base/);
}));

// idea-3177 (Sol rn-66b1eab8a0dd on 512b6659): with no fork the fallback scans the tip's history with `git log --name-only`,
// which lists no paths for merge commits. A Tier A path changed only in a merge resolution must still elevate.
test("idea-3177: no fork: a Tier A path changed only in a merge resolution elevates (full and delta scope)", withRepo(async ({ repo }) => {
  git(repo, ["checkout", "-q", "-b", UNIT]);
  commitFile(repo, "a.txt", T0);
  git(repo, ["checkout", "-q", "-b", "side"]);
  commitFile(repo, "b.txt", T0 + 1 * MIN);
  git(repo, ["checkout", "-q", UNIT]);
  const before = commitFile(repo, "c.txt", T0 + 2 * MIN);
  git(repo, ["merge", "-q", "--no-ff", "--no-commit", "side"], T0 + 3 * MIN);
  writeFileSync(join(repo, "auth.ts"), "resolution only\n");
  git(repo, ["add", "auth.ts"]);
  git(repo, ["commit", "-q", "--no-edit"], T0 + 3 * MIN);
  const merge = git(repo, ["rev-parse", "HEAD"]);
  commitFile(repo, "NOTES.md", T0 + 4 * MIN);
  git(repo, ["branch", "-q", "-D", "master"]);
  assert.equal((await reviewScope(repo, git(repo, ["rev-parse", "HEAD"]))).base, "");
  // Neither parent touches auth.ts: only the merge resolution does.
  assert.equal(git(repo, ["log", "--format=", "--name-only", "HEAD", "--"]).includes("auth.ts"), false);
  await assert.rejects(inspectReview(repo, { branch: UNIT, stakes: "normal" }), /verifiable full branch base/);
  // idea-3177: with no fork a delta is never narrowed (no base PASS can cover the branch up to it); it stays elevated.
  await assert.rejects(inspectReview(repo, { branch: UNIT, stakes: "normal", reviewRange: `${merge}..HEAD` }), /verifiable full branch base/);
  await assert.rejects(inspectReview(repo, { branch: UNIT, stakes: "normal", reviewRange: `${before}..HEAD` }), /verifiable full branch base/);
}));

// Merge u3: on a landed tip master's idea-3148 rules apply (a24c10305): a label range is judged on its own only when no
// fork can be proved (tip == origin/master) and is admission-only; a provable fork is never narrowed for Tier A.
test("rn-6bb883c49166 H1 (b): a landed branch whose delta base hides the fork never narrows a Tier A fork", withRepo(async ({ repo }) => {
  git(repo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
  git(repo, ["checkout", "-q", "-b", UNIT]);
  const auth = commitFile(repo, "auth.ts", T0);
  commitFile(repo, "NOTES.md", T0 + 30 * MIN);
  git(repo, ["checkout", "-q", "master"]);
  git(repo, ["merge", "-q", "--no-ff", "--no-edit", UNIT], T0 + 40 * MIN);
  const merge = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/master", merge]);
  // The delta base (a later round) makes the historical fork check return "".
  assert.equal(await reviewScope(repo, merge, auth).then(s => s.base), "");
  for (const checkout of ["master", UNIT]) {
    git(repo, ["checkout", "-q", checkout]);
    const labels = { stakes: "normal", reviewRange: `${auth}..${merge}` };
    if (checkout === "master") {
      const review = await inspectReview(repo, labels);
      assert.deepEqual([review.base, review.range, review.elevated], [auth, [`${auth}..${merge}`], false]);
      await assert.rejects(inspectReview(repo, { ...labels, "vs.review-base": auth }, merge), /verifiable full branch base/);
    } else {
      await assert.rejects(inspectReview(repo, labels), /narrows the proved fork/);
    }
  }
}));

// ---- Solid151 M1 (w27-sparse-m1): sparse worktrees carry skip-worktree (`S`) on excluded files absent from disk.

function ageWorktreeRefs(wtPath, commonGitDir, branch, ms) {
  const dotGit = readFileSync(join(wtPath, ".git"), "utf8").trim();
  const gitDir = dotGit.startsWith("gitdir:") ? path.resolve(wtPath, dotGit.slice(7).trim()) : join(wtPath, ".git");
  for (const f of [
    join(gitDir, "HEAD"),
    join(gitDir, "logs", "HEAD"),
    join(commonGitDir, "refs", "heads", branch),
    join(commonGitDir, "logs", "refs", "heads", branch),
    join(commonGitDir, "refs", "stash"),
    join(commonGitDir, "logs", "refs", "stash"),
    join(commonGitDir, "packed-refs"),
    join(commonGitDir, "refs"),
    join(commonGitDir, "logs", "refs"),
  ]) {
    try {
      utimesSync(f, ms / 1000, ms / 1000);
    } catch {}
  }
}

test(
  "Solid151 M1: clean sparse worktree (non-cone) is accepted; non-sparse worktree does no sparse git calls",
  withRepo(async ({ dir, repo }) => {
    mkdirSync(join(repo, "docs", "shots"), { recursive: true });
    mkdirSync(join(repo, "artifacts"), { recursive: true });
    writeFileSync(join(repo, "docs", "shots", "a.png"), "png\n");
    writeFileSync(join(repo, "artifacts", "b.png"), "png\n");
    writeFileSync(join(repo, "app.txt"), "hello\n");
    git(repo, ["add", "."], T0 - 40 * MIN);
    git(repo, ["commit", "-q", "-m", "media"], T0 - 40 * MIN);

    const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: join(dir, "sanctuary") };
    const wt = createManagedWorktree(repo, UNIT, { env, baseRef: "master", warn: () => {} });
    assert.equal(wt.sparse, true);
    const commonGitDir = join(repo, ".git");

    // Clean sparse worktree: accepted by observeWorktree.
    const obs = await observeWorktree(wt.path, defaultGit, { branch: UNIT });
    assert.equal(obs?.clean, true, "clean sparse worktree should be observed clean");
    assert.equal(observedNoChangeSince(obs, obs.lastMoveMs + OBSERVED_CHANGE_SLACK_MS + 1000), true);

    // End-to-end: a read-only maybe-only run in the sparse worktree is cleared.
    const tBase = Date.now() + 10 * MIN;
    commitFile(wt.path, "app.txt", tBase + 5 * MIN);
    const home = join(dir, "runner");
    mkdirSync(join(home, "agents"), { recursive: true });
    const writeLog = (id, lines) => writeFileSync(join(home, "agents", `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n"));
    writeLog("rn-claude1", [
      { ts: tBase, type: "created", cwd: wt.path },
      { ts: tBase + 4 * MIN, type: "tool", phase: "call", name: "Edit", input: { file_path: `${wt.path}/app.txt` } },
      { ts: tBase + 5 * MIN, type: "tool", phase: "call", name: "Bash", input: { command: "git commit -m app" } },
      { ts: tBase + 6 * MIN, type: "turn_done" },
    ]);
    writeLog("rn-gemini1", [
      { ts: tBase + 20 * MIN, type: "created", cwd: wt.path },
      { ts: tBase + 21 * MIN, type: "tool", phase: "call", kind: "execute", name: "npm test", command: "npm test" },
      { ts: tBase + 25 * MIN, type: "turn_done" },
    ]);
    ageWorktreeRefs(wt.path, commonGitDir, UNIT, tBase + 5 * MIN);
    const runs = [{ ...CLAUDE, cwd: wt.path }, { ...GEMINI, cwd: wt.path, status: "closed" }];
    const ev = await loadWriterEvidence({ cwd: wt.path, branch: UNIT, runs, home, observe: true });
    assert.equal(ev.observed["rn-gemini1"]?.clean, true);
    assert.deepEqual(ids(writerRunsByEvidence(runs, ev)), ["rn-claude1"]);

    // Non-sparse worktree (--full): unchanged, never calls config or sparse-checkout check-rules.
    const fullWt = createManagedWorktree(repo, `${UNIT}-full`, { env, baseRef: "master", full: true, warn: () => {} });
    assert.equal(fullWt.sparse, false);
    const seen = [];
    const spyingGit = async (cwd, args, opts) => {
      seen.push(args.join(" "));
      return defaultGit(cwd, args, opts);
    };
    ageWorktreeRefs(fullWt.path, commonGitDir, `${UNIT}-full`, T0 - 20 * MIN);
    const fullObs = await observeWorktree(fullWt.path, spyingGit, { branch: `${UNIT}-full` });
    assert.equal(fullObs?.clean, true);
    assert.equal(seen.some((a) => a.includes("sparse-checkout") || a.includes("core.sparseCheckout")), false, seen.join("\n"));
  }),
);

test(
  "Solid151 M1: sparse worktree fails closed on in-pattern S, present file/symlink/parent-replaced, config off, assume-unchanged, staged-then-sparsed, cone sparse-index, and git/output errors",
  withRepo(async ({ dir, repo }) => {
    mkdirSync(join(repo, "docs", "shots"), { recursive: true });
    mkdirSync(join(repo, "artifacts"), { recursive: true });
    writeFileSync(join(repo, "docs", "shots", "a.png"), "png\n");
    writeFileSync(join(repo, "artifacts", "b.png"), "png\n");
    writeFileSync(join(repo, "app.txt"), "orig\n");
    git(repo, ["add", "."], T0 - 40 * MIN);
    git(repo, ["commit", "-q", "-m", "media"], T0 - 40 * MIN);

    const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: join(dir, "sanctuary") };
    const wt = createManagedWorktree(repo, UNIT, { env, baseRef: "master", warn: () => {} });
    const commonGitDir = join(repo, ".git");
    const check = async (gitFn = defaultGit) => {
      ageWorktreeRefs(wt.path, commonGitDir, UNIT, T0 - 20 * MIN);
      return observeWorktree(wt.path, gitFn, { branch: UNIT });
    };
    assert.equal((await check())?.clean, true, "baseline sparse worktree clean");

    // 1. skip-worktree on an in-pattern file (absent on disk, hiding deletion from git status) -> strict (null).
    rmSync(join(wt.path, "app.txt"));
    git(wt.path, ["update-index", "--skip-worktree", "app.txt"]);
    assert.equal(git(wt.path, ["ls-files", "-v", "app.txt"]), "S app.txt");
    assert.equal(git(wt.path, ["status", "--porcelain"]), "");
    assert.equal(await check(), null, "skip-worktree on in-pattern file");
    git(wt.path, ["update-index", "--no-skip-worktree", "app.txt"]);
    git(wt.path, ["checkout", "-q", "--", "app.txt"]);
    assert.equal((await check())?.clean, true);

    // 2. Present file outside sparse patterns (at an S path) -> strict (clean: false if git clears S on present file, or null if S stays).
    mkdirSync(join(wt.path, "docs", "shots"), { recursive: true });
    writeFileSync(join(wt.path, "docs", "shots", "a.png"), "hidden edit\n");
    const presentObs = await check();
    assert.ok(presentObs === null || presentObs.clean === false, "present file at excluded S path must be strict");
    assert.equal(observedNoChangeSince(presentObs, Date.now() + 60 * 1000), false);
    // Also when ls-files reports `S` (older git or file created after ls-files / status) -> strictly null via lstat.
    const presentAfterStatus = async (cwd, args, opts) => {
      const out = await defaultGit(cwd, args, opts);
      if (args.includes("status")) {
        mkdirSync(join(wt.path, "docs", "shots"), { recursive: true });
        writeFileSync(join(wt.path, "docs", "shots", "a.png"), "raced edit\n");
      }
      return out;
    };
    rmSync(join(wt.path, "docs", "shots"), { recursive: true, force: true });
    assert.equal(await check(presentAfterStatus), null, "file created at excluded S path between status and lstat");
    rmSync(join(wt.path, "docs", "shots"), { recursive: true, force: true });
    assert.equal((await check())?.clean, true);

    // 3. Dangling symlink at an S path -> strict (clean: false or null; strictly null when ls-files keeps S).
    mkdirSync(join(wt.path, "docs", "shots"), { recursive: true });
    symlinkSync(join(dir, "does-not-exist"), join(wt.path, "docs", "shots", "a.png"));
    const symObs = await check();
    assert.ok(symObs === null || symObs.clean === false, "dangling symlink at excluded S path must be strict");
    assert.equal(observedNoChangeSince(symObs, Date.now() + 60 * 1000), false);
    const keepSGit = async (cwd, args, opts) => {
      const out = await defaultGit(cwd, args, opts);
      return args.includes("ls-files") && typeof out === "string" ? out.replace("H docs/shots/a.png\0", "S docs/shots/a.png\0") : out;
    };
    assert.equal(await check(keepSGit), null, "dangling symlink caught by lstat when ls-files reports S");
    rmSync(join(wt.path, "docs", "shots"), { recursive: true, force: true });
    assert.equal((await check())?.clean, true);

    // 4. Parent directory of an S path replaced by a file or symlink (even dangling) -> strict (null).
    mkdirSync(join(wt.path, "docs"), { recursive: true });
    writeFileSync(join(wt.path, "docs", "shots"), "not a dir\n");
    assert.equal(await check(), null, "parent dir replaced by file");
    rmSync(join(wt.path, "docs", "shots"));
    symlinkSync(join(dir, "does-not-exist"), join(wt.path, "docs", "shots"));
    assert.equal(await check(), null, "parent dir replaced by dangling symlink");
    rmSync(join(wt.path, "docs", "shots"));
    const emptyDir = join(dir, "empty-target");
    mkdirSync(emptyDir, { recursive: true });
    symlinkSync(emptyDir, join(wt.path, "docs", "shots"));
    assert.equal(await check(), null, "parent dir replaced by symlink to empty dir");
    rmSync(join(wt.path, "docs", "shots"));
    assert.equal((await check())?.clean, true);

    // 5. core.sparseCheckout off with S entries still in index -> strict (null).
    git(wt.path, ["config", "--worktree", "core.sparseCheckout", "false"]);
    assert.equal(await check(), null, "sparse config off with S entries");
    git(wt.path, ["config", "--worktree", "core.sparseCheckout", "true"]);
    assert.equal((await check())?.clean, true);

    // 6. assume-unchanged on an excluded S path (lowercase 's') -> strict (null).
    git(wt.path, ["update-index", "--assume-unchanged", "docs/shots/a.png"]);
    assert.equal(await check(), null, "assume-unchanged on S entry");
    git(wt.path, ["update-index", "--no-assume-unchanged", "docs/shots/a.png"]);
    assert.equal((await check())?.clean, true);

    // 7. Staged-then-sparsed edit: staged content differs from HEAD -> strict (clean: false).
    writeFileSync(join(wt.path, "app.txt"), "staged secret\n");
    git(wt.path, ["add", "app.txt"]);
    execFileSync("git", ["sparse-checkout", "set", "--no-cone", "--stdin"], {
      cwd: wt.path,
      input: "/*\n!/docs/shots/**\n!/artifacts/**\n!/app.txt\n",
      encoding: "utf8",
    });
    assert.equal(git(wt.path, ["ls-files", "-v", "app.txt"]).startsWith("S "), true);
    const stagedObs = await check();
    assert.deepEqual(stagedObs, { clean: false }, "staged-then-sparsed must show dirty");
    assert.equal(observedNoChangeSince(stagedObs, T0 + 1000), false);
    execFileSync("git", ["sparse-checkout", "set", "--no-cone", "--stdin"], {
      cwd: wt.path,
      input: "/*\n!/docs/shots/**\n!/artifacts/**\n",
      encoding: "utf8",
    });
    git(wt.path, ["reset", "-q", "HEAD", "--", "app.txt"]);
    git(wt.path, ["checkout", "-q", "--", "app.txt"]);
    assert.equal((await check())?.clean, true);

    // 8. Git failure and malformed output -> strict (null).
    const failConfig = async (cwd, args, opts) => (args.includes("core.sparseCheckout") ? null : defaultGit(cwd, args, opts));
    assert.equal(await check(failConfig), null, "git config failure");
    const failCheckRules = async (cwd, args, opts) => (args.includes("check-rules") ? null : defaultGit(cwd, args, opts));
    assert.equal(await check(failCheckRules), null, "git check-rules failure");
    const badLsFiles = async (cwd, args, opts) => (args.includes("ls-files") ? "S \0" : defaultGit(cwd, args, opts));
    assert.equal(await check(badLsFiles), null, "malformed empty S path");
    const traversalLsFiles = async (cwd, args, opts) => (args.includes("ls-files") ? "S ../escape\0" : defaultGit(cwd, args, opts));
    assert.equal(await check(traversalLsFiles), null, "malformed traversal S path");

    // 9. Cone mode with sparse index (directory S entries like `S artifacts/`).
    const coneWt = createManagedWorktree(repo, `${UNIT}-cone`, { env, baseRef: "master", full: true, warn: () => {} });
    git(coneWt.path, ["sparse-checkout", "init", "--cone", "--sparse-index"]);
    git(coneWt.path, ["sparse-checkout", "set", "docs"]);
    const checkCone = async (gitFn = defaultGit) => {
      ageWorktreeRefs(coneWt.path, commonGitDir, `${UNIT}-cone`, T0 - 20 * MIN);
      return observeWorktree(coneWt.path, gitFn, { branch: `${UNIT}-cone` });
    };
    assert.equal(git(coneWt.path, ["ls-files", "-v", "--sparse"]).includes("S artifacts/"), true);
    assert.equal((await checkCone())?.clean, true, "clean cone sparse-index worktree");
    mkdirSync(join(coneWt.path, "artifacts"), { recursive: true });
    writeFileSync(join(coneWt.path, "artifacts", "b.png"), "cone hidden edit\n");
    const coneFileObs = await checkCone();
    assert.ok(coneFileObs === null || coneFileObs.clean === false, "present file under cone sparse-index dir");
    rmSync(join(coneWt.path, "artifacts"), { recursive: true, force: true });
    // Dir created after status while ls-files returned `S artifacts/` -> strictly null via lstat.
    const dirAfterStatus = async (cwd, args, opts) => {
      const out = await defaultGit(cwd, args, opts);
      if (args.includes("status")) mkdirSync(join(coneWt.path, "artifacts"), { recursive: true });
      return out;
    };
    assert.equal(await checkCone(dirAfterStatus), null, "present dir for sparse-index directory entry");
    rmSync(join(coneWt.path, "artifacts"), { recursive: true, force: true });
    symlinkSync(join(dir, "does-not-exist"), join(coneWt.path, "artifacts"));
    assert.equal(await checkCone(), null, "dangling symlink for sparse-index directory entry");
    rmSync(join(coneWt.path, "artifacts"));
    writeFileSync(join(coneWt.path, "artifacts"), "file instead of dir\n");
    assert.equal(await checkCone(), null, "regular file for sparse-index directory entry");
    rmSync(join(coneWt.path, "artifacts"));
    assert.equal((await checkCone())?.clean, true);
  }),
);

test(
  "Solid199 M1 + L1 (w27-observe-lows): U+FFFD in S paths and stdin-dropping check-rules wrappers fail closed",
  withRepo(async ({ dir, repo }) => {
    mkdirSync(join(repo, "docs", "shots"), { recursive: true });
    writeFileSync(join(repo, "docs", "shots", "a.png"), "png\n");
    writeFileSync(join(repo, "app.txt"), "hello\n");
    git(repo, ["add", "."], T0 - 40 * MIN);
    git(repo, ["commit", "-q", "-m", "media"], T0 - 40 * MIN);

    const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: join(dir, "sanctuary") };
    const wt = createManagedWorktree(repo, UNIT, { env, baseRef: "master", warn: () => {} });
    const commonGitDir = join(repo, ".git");
    const check = async (gitFn = defaultGit) => {
      ageWorktreeRefs(wt.path, commonGitDir, UNIT, T0 - 20 * MIN);
      return observeWorktree(wt.path, gitFn, { branch: UNIT });
    };
    assert.equal((await check())?.clean, true, "baseline sparse worktree clean");

    // M1 (stubbed): S path containing U+FFFD (lossy UTF-8 decode) -> null (fail closed).
    const fffdLsFiles = async (cwd, args, opts) => (
      args.includes("ls-files") ? "H app.txt\0S docs/shots/bad-\uFFFD.png\0" : defaultGit(cwd, args, opts)
    );
    assert.equal(await check(fffdLsFiles), null, "U+FFFD in S path must fail closed");

    // L1: git wrapper that drops opts/stdin -> sparse-checkout check-rules receives empty stdin and outputs "" -> null.
    const dropStdinGit = async (cwd, args) => defaultGit(cwd, args);
    assert.equal(await check(dropStdinGit), null, "stdin-dropping git wrapper must fail closed on clean sparse worktree");

    // L1: stdin-dropping git wrapper with an in-pattern S file (hiding deletion) must ALSO fail closed (not misclassify as clean).
    rmSync(join(wt.path, "app.txt"));
    git(wt.path, ["update-index", "--skip-worktree", "app.txt"]);
    assert.equal(await check(dropStdinGit), null, "stdin-dropping git wrapper must fail closed on in-pattern S entry");
    git(wt.path, ["update-index", "--no-skip-worktree", "app.txt"]);
    git(wt.path, ["checkout", "-q", "--", "app.txt"]);

    // L1: stub returning "" for check-rules unconditionally -> null.
    const emptyCheckRulesGit = async (cwd, args, opts) => (args.includes("check-rules") ? "" : defaultGit(cwd, args, opts));
    assert.equal(await check(emptyCheckRulesGit), null, "empty check-rules stub must fail closed");

    // L1: index with only S entries (no H positive-control probe) -> null.
    const onlySLsFiles = async (cwd, args, opts) => (
      args.includes("ls-files") ? "S docs/shots/a.png\0" : defaultGit(cwd, args, opts)
    );
    assert.equal(await check(onlySLsFiles), null, "S-only index without H probe must fail closed");

    // M1 (real git on POSIX): non-UTF-8 byte in a tracked excluded filename decodes to U+FFFD -> null.
    if (process.platform === "linux") {
      const rawName = Buffer.concat([Buffer.from(join(repo, "docs", "shots", "bad-")), Buffer.from([0xff]), Buffer.from(".png")]);
      writeFileSync(rawName, "png\n");
      git(repo, ["add", "."], T0 - 30 * MIN);
      git(repo, ["commit", "-q", "-m", "non-utf8"], T0 - 30 * MIN);
      const nonUtf8Wt = createManagedWorktree(repo, `${UNIT}-nonutf8`, { env, baseRef: "master", warn: () => {} });
      ageWorktreeRefs(nonUtf8Wt.path, commonGitDir, `${UNIT}-nonutf8`, T0 - 20 * MIN);
      const lsOut = await defaultGit(nonUtf8Wt.path, ["-c", "core.fsmonitor=false", "ls-files", "-v", "-z", "--sparse"]);
      assert.equal(lsOut.includes("\uFFFD"), true, "expected git ls-files UTF-8 decode to contain U+FFFD");
      assert.equal(await observeWorktree(nonUtf8Wt.path, defaultGit, { branch: `${UNIT}-nonutf8` }), null, "real non-UTF-8 S path must fail closed");
    }
  }),
);

test("idea-2719 / idea-3175: zero-commit atUpstream worktree gets non-code scope at normal stakes; Tier A and verifyReview still refuse",
  withRepo(async ({ dir, repo }) => {
    commitFile(repo, "tokens.ts", T0);
    git(repo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
    const tip = git(repo, ["rev-parse", "HEAD"]);
    const wt = join(dir, "wt-plan");
    git(repo, ["worktree", "add", "-q", "-b", "unit-plan-review", wt, "origin/master"]);

    const scope = await reviewScope(wt, tip);
    assert.equal(scope.base, "");
    assert.deepEqual(scope.range, []);
    assert.equal(scope.atUpstream, true);

    // Admission (!expectedTip) at stakes=normal: no-diff non-code scope instead of whole-history Tier A scan.
    const normal = await inspectReview(wt, { stakes: "normal", kind: "docs" });
    assert.equal(normal.elevated, false);
    assert.equal(normal.stakes, "normal");
    assert.equal(normal.base, "");
    assert.equal(normal.tip, "");
    assert.deepEqual(normal.range, []);
    assert.equal(normal.nonCode, true);

    // Explicit Tier A stakes still throw even at 0 commits ahead.
    await assert.rejects(() => inspectReview(wt, { stakes: "tierA-security" }), /Tier A requires a verifiable full branch base/);
    await assert.rejects(() => inspectReview(wt, { stakes: "normal", "vs.min-stakes": "tierA-security" }), /Tier A requires a verifiable full branch base/);

    // verifyReview (expectedTip set) must NEVER take the atUpstream shortcut on a mainline tip with Tier A paths.
    await assert.rejects(() => inspectReview(wt, { stakes: "normal" }, tip), /Tier A requires a verifiable full branch base/);
    const nonCodeAgent = {
      id: "rn-plan",
      provider: "claude",
      model: "claude-opus-5-5",
      cwd: wt,
      chainProvenance: { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false },
      labels: { stakes: "normal", "vs.review-tip": tip, "vs.review-base": "", "vs.review-branch": "unit-plan-review", "vs.review-evidence": "non-code" },
    };
    await assert.rejects(() => verifyReview(wt, tip, nonCodeAgent, async () => []), /Non-code review cannot attest a code tip|Tier A requires/);
    // Even without the non-code stamp, expectedTip prevents atUpstream from bypassing Tier A at the mainline tip.
    const unstampedAgent = { ...nonCodeAgent, labels: { ...nonCodeAgent.labels, "vs.review-evidence": undefined } };
    await assert.rejects(() => verifyReview(wt, tip, unstampedAgent, async () => []), /Tier A requires a verifiable full branch base/);

    // No kind=docs bypass: an unpushed lead commit touching Tier A paths still elevates to Tier A.
    commitFile(repo, "auth.ts", T0 + MIN);
    const leadCommitReview = await inspectReview(repo, { stakes: "normal", kind: "docs" });
    assert.equal(leadCommitReview.elevated, true);
    assert.equal(leadCommitReview.stakes, "tierA-security");
  }),
);
