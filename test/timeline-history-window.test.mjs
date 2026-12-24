import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { scanTimelineHistory } from "../server/timeline-history.mjs";

// Dec 24: "Agn u4" and "Registry" merged Dec 12 but still showed "Frozen". git reads `--since=14d` as "the 14th of the month", so on
// Dec 24 the scan covered ten days, and a later "vs.parent" label write on the parked agents counted as activity.
const TMP = join(process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "hub265"));
const NOW = Date.parse("2026-12-24T02:21:15Z");
const DAY = 86_400_000;
const MERGED = NOW - 12 * DAY;
const iso = ms => new Date(ms).toISOString();
const cwdOf = unit => `/home/u/.vibesquad/worktrees/VibeSquad/${unit}`;

function sandbox(t) {
  mkdirSync(TMP, { recursive: true });
  const root = mkdtempSync(join(TMP, "thw-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentsDir = join(root, "runner", "agents");
  const repoDir = join(root, "VibeSquad");
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  return { root, agentsDir, repoDir };
}
function agent(agentsDir, id, unit, start, events, profile = "Implement") {
  const file = join(agentsDir, `${id}.jsonl`);
  const lines = [{ seq: 0, ts: start, type: "created", cwd: cwdOf(unit), meta: { team: "vibesquad", role: "worker", profile, labels: {} } }, ...events];
  writeFileSync(file, lines.map(l => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  utimesSync(file, NOW / 1000 - 60, NOW / 1000 - 60);
}
const label = (ts, labels = { "vs.parent": "rn-new" }) => ({ ts, type: "meta", patch: { labels } });
const parked = (ts, pad = 0) => ({ ts, type: "parked", systemPrompt: "x".repeat(pad) });
const scan = (box, gitLogFn) => scanTimelineHistory({
  homeDir: box.root, rootDir: box.root, repoDir: box.repoDir, project: "vibesquad", nowFn: () => NOW, cache: { filesByDir: new Map(), dirs: new Map(), projects: new Map() },
  ...(gitLogFn ? { gitLogFn } : {}),
});
const merge = (unit, at = MERGED) => async () => `${"a".repeat(40)}\0${at / 1000}\0Merge ${unit}: done (@x)\n`;

test("the git window is 14 days back from now, not the 14th of the month", async t => {
  const box = sandbox(t);
  const git = (args, at) => execFileSync("git", args, { cwd: box.repoDir, stdio: "pipe", encoding: "utf8", env: {
    ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
    ...(at ? { GIT_AUTHOR_DATE: iso(at), GIT_COMMITTER_DATE: iso(at) } : {}),
  } });
  git(["init", "-b", "master"]);
  git(["commit", "--allow-empty", "-m", "base"], NOW - 20 * DAY);
  for (const [unit, at] of [["too-old", NOW - 15 * DAY], ["agn-u4", MERGED], ["recent", NOW - DAY]]) {
    git(["checkout", "-b", unit]);
    git(["commit", "--allow-empty", "-m", unit], at - 60_000);
    git(["checkout", "master"]);
    git(["merge", "--no-ff", unit, "-m", `Merge ${unit}: done (@x)`], at);
    agent(box.agentsDir, `rn-${unit}`, unit, at - 3_600_000, [parked(at - 30_000)]);
  }
  const { units } = await scan(box);
  const landed = Object.fromEntries(units.map(u => [u.unit, u.landedAt]));
  assert.deepEqual(landed, { "too-old": null, "agn-u4": Math.floor(MERGED / 1000) * 1000, recent: Math.floor((NOW - DAY) / 1000) * 1000 });
});

const AT = Math.floor(MERGED / 1000) * 1000;
const WORK = AT - 60_000;
const LATER = AT + 5 * DAY;
test("a label write or an archive after the merge is not the unit's last activity", async t => {
  const box = sandbox(t);
  agent(box.agentsDir, "rn-writer", "agn-u4", AT - DAY, [parked(WORK), label(LATER), { ts: LATER + 1, type: "archive" }]);
  const h = await scan(box, merge("agn-u4", AT));
  assert.equal(h.units[0].lastEventAt, WORK);
  assert.deepEqual(h.labelOnly, [{ agentId: "rn-writer", workAt: WORK, seenAt: LATER + 1 }]);
});

// Dec 24: 34 units merged into a join branch, and the join merged to master, still showed as open: master has no "Merge <unit>" of theirs.
const T0 = NOW - 2 * DAY;
const at = min => T0 + min * 60_000;
const sec = ms => Math.floor(ms / 1000) * 1000;
function repo(t) {
  const box = sandbox(t);
  const git = (args, ms = T0) => execFileSync("git", args, { cwd: box.repoDir, stdio: "pipe", encoding: "utf8", env: {
    ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
    GIT_AUTHOR_DATE: iso(ms), GIT_COMMITTER_DATE: iso(ms),
  } }).trim();
  const commit = (branch, min) => { git(["checkout", "-q", branch]); git(["commit", "--allow-empty", "-m", `${branch} ${min}`], at(min)); };
  const merge = (into, from, min, subject) => { git(["checkout", "-q", into]); git(["merge", "--no-ff", from, "-m", subject], at(min)); };
  git(["init", "-q", "-b", "master"]);
  git(["commit", "--allow-empty", "-m", "base"], at(0));
  const calls = [];
  const cache = { filesByDir: new Map(), dirs: new Map(), projects: new Map() };
  const gitFn = async (_dir, args) => { calls.push(args); return git(args); };
  const landings = async (over = {}) => {
    calls.length = 0;
    const { units } = await scanTimelineHistory({ homeDir: box.root, rootDir: box.root, repoDir: box.repoDir, project: "vibesquad", nowFn: () => NOW, cache, gitFn, ...over });
    r.scanned = units;
    return Object.fromEntries(units.map(u => [u.unit, [u.landedAt, u.landedSha]]));
  };
  /** What the last scan said about work that is not in master: the time of the newest such commit, or null. */
  const built = () => Object.fromEntries(r.scanned.map(u => [u.unit, u.builtAt ?? null]));
  const units = (...names) => names.forEach(n => agent(box.agentsDir, `rn-${n}`, n, at(1), [parked(at(3))]));
  /** `unit` has a commit, went into `join` under a subject that does not name it, and the join went into master at minute 30. */
  const viaJoin = () => {
    git(["branch", "join"]);
    git(["checkout", "-q", "-b", "unit"]);
    commit("unit", 2);
    merge("join", "unit", 10, "merge: decide mock pass");
  };
  const landJoin = () => merge("master", "join", 30, "Merge join: the new look");
  const r = { git, commit, merge, landings, units, viaJoin, landJoin, calls, cache, built, agentsDir: box.agentsDir };
  return r;
}
const NONE = [null, null];
const LANDED = [sec(at(30)), null];

test("a unit that landed through a join branch has landed when the join reached master", async t => {
  const r = repo(t);
  r.units("unit", "join");
  r.viaJoin();
  assert.deepEqual((await r.landings()).unit, NONE, "the join is not in master yet");
  r.landJoin();
  const after = await r.landings();
  assert.deepEqual(after.unit, LANDED, "no sha: the join's merge is not this unit's own");
  assert.deepEqual(after.join, [sec(at(30)), r.git(["rev-parse", "master"])], "a direct merge keeps its sha");
});

test("a unit named by its merge into the join lands when master gets it, under its own merge", async t => {
  const r = repo(t);
  r.units("unit");
  r.git(["branch", "join"]);
  r.git(["checkout", "-q", "-b", "unit"]);
  r.commit("unit", 2);
  r.merge("join", "unit", 10, "Merge unit: first part");
  const own = r.git(["rev-parse", "join"]);
  r.landJoin();
  assert.deepEqual((await r.landings()).unit, [sec(at(30)), own]);
});

test("a branch without commits of its own has not landed", async t => {
  const r = repo(t);
  r.units("from-base", "from-unit", "forwarded", "from-master");
  r.git(["branch", "from-base"]);
  r.git(["branch", "forwarded"]);
  r.viaJoin();
  r.git(["branch", "from-unit", "unit"]); // Cut from work that lands later: its tip is off master's own line.
  r.landJoin();
  r.git(["branch", "from-master"]);
  r.git(["checkout", "-q", "forwarded"]);
  r.git(["merge", "--ff-only", "unit"]);
  assert.deepEqual(await r.landings(), { "from-base": NONE, "from-unit": NONE, forwarded: NONE, "from-master": NONE });
});

test("a landed branch with new commits is open again, and lands again with them", async t => {
  const r = repo(t);
  r.units("unit");
  r.viaJoin();
  r.landJoin();
  assert.deepEqual((await r.landings()).unit, LANDED);
  r.commit("unit", 40);
  assert.deepEqual((await r.landings()).unit, NONE);
  r.merge("join", "unit", 50, "merge: decide mock pass 2");
  r.merge("master", "join", 60, "Merge join: more");
  assert.deepEqual((await r.landings()).unit, [sec(at(60)), null]);
});

test("commits a rebase or an amend left behind do not count, the ones that landed do", async t => {
  const r = repo(t);
  r.units("unit", "dropped");
  r.git(["branch", "join"]);
  r.git(["checkout", "-q", "-b", "dropped"]);
  r.commit("dropped", 2);
  r.git(["reset", "-q", "--hard", "master"]);
  r.git(["checkout", "-q", "-b", "unit"]);
  r.commit("unit", 2);
  r.git(["commit", "--amend", "--allow-empty", "-m", "unit amended"], at(4));
  r.merge("join", "unit", 10, "merge: decide mock pass");
  r.landJoin();
  assert.deepEqual(await r.landings(), { unit: LANDED, dropped: NONE });
});

test("a deleted branch keeps the landing we saw and never gains one", async t => {
  const r = repo(t);
  r.units("unit");
  r.viaJoin();
  r.landJoin();
  assert.deepEqual((await r.landings()).unit, LANDED);
  r.git(["branch", "-D", "unit"]);
  assert.deepEqual((await r.landings()).unit, LANDED);
  const fresh = { cache: { filesByDir: new Map(), dirs: new Map(), projects: new Map() } };
  assert.deepEqual((await r.landings(fresh)).unit, NONE, "nothing recorded says it landed");
});

test("a quiet scan costs one ref listing, and a failed git read keeps the last landings", async t => {
  const r = repo(t);
  r.units("unit");
  r.viaJoin();
  r.landJoin();
  await r.landings();
  assert.equal(r.calls.length, 3);
  assert.deepEqual((await r.landings()).unit, LANDED);
  assert.deepEqual(r.calls.map(a => a[0]), ["for-each-ref"]);
  const broken = { gitFn: async () => { throw new Error("git timed out"); } };
  assert.deepEqual((await r.landings(broken)).unit, LANDED);
  const first = { ...broken, cache: { filesByDir: new Map(), dirs: new Map(), projects: new Map() } };
  assert.deepEqual((await r.landings(first)).unit, NONE);
});

test("a unit with commits master lacks reports the newest one until master has it", async t => {
  const r = repo(t);
  r.units("unit", "empty");
  r.git(["branch", "empty"]);
  r.viaJoin();
  await r.landings();
  assert.deepEqual(r.built(), { unit: sec(at(2)), empty: null });
  r.landJoin();
  await r.landings();
  assert.deepEqual(r.built(), { unit: null, empty: null });
  r.commit("unit", 40);
  await r.landings();
  assert.deepEqual(r.built(), { unit: sec(at(40)), empty: null });
  assert.equal(r.scanned.find(u => u.unit === "empty").nothingToLand, undefined, "a builder without commits yet is not a review copy");
});

test("only a review copy without work of its own has nothing to land", async t => {
  const r = repo(t);
  for (const unit of ["copy", "joined", "gone", "wrote"]) agent(r.agentsDir, `rn-${unit}`, unit, at(1), [parked(at(3))], "Review");
  r.viaJoin();
  for (const unit of ["copy", "joined", "wrote"]) r.git(["branch", unit, "master"]);
  r.commit("joined", 4);
  r.git(["reset", "-q", "--hard", "master"]);
  r.git(["reflog", "expire", "--expire=all", "refs/heads/joined"]); // Leaves no record of what was made here.
  r.commit("wrote", 5);
  const nothing = async () => { await r.landings(); return Object.fromEntries(r.scanned.map(u => [u.unit, u.nothingToLand === true])); };
  assert.deepEqual(await nothing(), { copy: true, joined: false, gone: true, wrote: false });
  r.merge("copy", "unit", 6, "merge the work to test it");
  assert.equal((await nothing()).copy, true, "a merge made only to check the work is not its own work");
  assert.deepEqual(r.built().wrote, null, "a reviewer's notes are not a feature waiting to go live");
});
