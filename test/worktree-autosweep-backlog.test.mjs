// idea-3470 block A (with idea-2797, idea-2253): the server auto-sweep re-reads live cwds before each removal, keeps
// worktrees a live process or recent git activity is using, walks the whole backlog daily / on the disk alarm, and logs
// a per-pass metric. Branches always survive; report mode removes nothing.
import "./setup/hermetic.mjs";
import "./setup/worktree-runner.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { AUTOSWEEP_HEAVY, compileCacheAfterBacklog, createWorktreeAutoSweep } from "../server/worktree-autosweep.mjs";

const git = (args, cwd) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 30_000 }).trim();

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "master"], dir);
  git(["config", "user.email", "t@example.invalid"], dir);
  git(["config", "user.name", "t"], dir);
  writeFile(dir, "README.md", "base\n");
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "init"], dir);
}
function writeFile(dir, rel, text) {
  const p = join(dir, rel);
  mkdirSync(resolve(p, ".."), { recursive: true });
  writeFileSync(p, text);
}
function commitFile(dir, rel, text) {
  writeFile(dir, rel, text);
  git(["add", rel], dir);
  git(["commit", "-q", "-m", `edit ${rel}`], dir);
}
function addWorktree(repo, sanct, branch) {
  const p = join(sanct, "repo", branch);
  mkdirSync(join(sanct, "repo"), { recursive: true });
  git(["worktree", "add", "-q", "-b", branch, p, "HEAD"], repo);
  return p;
}
const branchExists = (repo, b) => {
  try {
    git(["rev-parse", "--verify", "--quiet", `refs/heads/${b}`], repo);
    return true;
  } catch {
    return false;
  }
};
const byBranch = (res) => Object.fromEntries((res.results ?? []).map((r) => [r.branch, r]));
/** Age a worktree's git metadata (its .git file, private git dir, and HEAD reflog entry timestamps) so neither freshness nor recent git activity holds it. */
function age(wt, ms = 3 * 24 * 60 * 60_000) {
  const t = new Date(Date.now() - ms);
  const gd = git(["rev-parse", "--absolute-git-dir"], wt);
  const log = join(gd, "logs", "HEAD");
  try {
    const sec = Math.floor(t.getTime() / 1000);
    const aged = readFileSync(log, "utf8").split("\n").map((l) => {
      const tab = l.indexOf("\t");
      const head = (tab >= 0 ? l.slice(0, tab) : l).replace(/(<[^>]*>) \d+ ([+-]\d{4})$/, `$1 ${sec} $2`);
      return tab >= 0 ? head + l.slice(tab) : head;
    }).join("\n");
    writeFileSync(log, aged);
  } catch {}
  for (const f of [join(wt, ".git"), ...readdirSync(gd).map((n) => join(gd, n)), log]) {
    try {
      utimesSync(f, t, t);
    } catch {}
  }
}
function fixture(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sanct = join(root, "sanct");
  const repo = join(root, "repo");
  initRepo(repo);
  git(["update-ref", "refs/remotes/origin/master", "HEAD"], repo);
  return { root, sanct, repo, elsewhere: [{ id: "other", status: "running", cwd: join(root, "elsewhere") }] };
}
const merge = (repo, branch) => {
  git(["merge", "-q", "--no-ff", "-m", `Merge branch '${branch}'`, branch], repo);
  git(["update-ref", "refs/remotes/origin/master", "HEAD"], repo);
};

test("idea-2797: a live cwd that appears between the tick's roster snapshot and the removal keeps the worktree", async (t) => {
  const { sanct, repo, elsewhere } = fixture(t, "vs-3470-2797-");
  const late = addWorktree(repo, sanct, "unit-late");
  commitFile(late, "l.txt", "l");
  const go = addWorktree(repo, sanct, "unit-go");
  commitFile(go, "g.txt", "g");
  age(late);
  age(go);
  let roster = elsewhere;
  let reads = 0;
  const sweep = createWorktreeAutoSweep({
    root: sanct,
    apply: true,
    backlogEveryMs: Infinity,
    listAgents: async () => elsewhere, // the tick-start snapshot never sees the late agent
    readRoster: () => (reads++, roster),
    log: () => {},
  });
  await sweep.tick();
  merge(repo, "unit-late");
  merge(repo, "unit-go");
  roster = [...elsewhere, { id: "late", status: "running", cwd: late }];
  const by = byBranch(await sweep.tick());
  assert.equal(by["unit-late"].action, "kept");
  assert.equal(by["unit-late"].reason, "live-cwd");
  assert.equal(by["unit-go"].action, "removed", JSON.stringify(by["unit-go"]));
  assert.ok(reads >= 2, `roster re-read before each removal (reads=${reads})`);
  assert.ok(existsSync(late) && !existsSync(go));
  assert.ok(branchExists(repo, "unit-go"), "branch survives removal");
});

test("idea-2797: no roster reader on apply keeps every worktree (fail closed)", async (t) => {
  const { sanct, repo, elsewhere } = fixture(t, "vs-3470-2797b-");
  const wt = addWorktree(repo, sanct, "unit-blind");
  commitFile(wt, "b.txt", "b");
  age(wt);
  const sweep = createWorktreeAutoSweep({ root: sanct, apply: true, backlogEveryMs: Infinity, listAgents: async () => elsewhere, log: () => {} });
  await sweep.tick();
  merge(repo, "unit-blind");
  const r = byBranch(await sweep.tick())["unit-blind"];
  assert.equal(r.reason, "live-cwd-unknown");
  assert.ok(existsSync(wt));
});

test("idea-2253: a lead whose roster cwd is the main checkout keeps its merge worktree (recent git activity, then its live shell)", async (t) => {
  const { sanct, repo } = fixture(t, "vs-3470-2253-");
  const mwt = addWorktree(repo, sanct, "merge-unit");
  commitFile(mwt, "m.txt", "m"); // the lead's merge work, done in the merge worktree just now
  const lead = [{ id: "lead", status: "running", cwd: repo }]; // roster says: main checkout
  const mk = (extra = {}) => createWorktreeAutoSweep({ root: sanct, apply: true, backlogEveryMs: Infinity, listAgents: async () => lead, readRoster: () => lead, log: () => {}, ...extra });
  const sweep = mk();
  await sweep.tick();
  merge(repo, "merge-unit");
  let r = byBranch(await sweep.tick())["merge-unit"];
  assert.equal(r.reason, "recent-git-activity", JSON.stringify(r));
  assert.ok(existsSync(mwt));

  if (process.platform === "linux") {
    // hours later, git quiet, but the lead's shell still sits in the merge worktree: live-process keeps it
    age(mwt);
    const { spawn } = await import("node:child_process");
    const shell = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: join(mwt), stdio: "ignore" });
    t.after(() => shell.kill());
    await new Promise((r) => setTimeout(r, 200));
    const s2 = mk();
    const res = await s2.backlog();
    r = byBranch(res)["merge-unit"];
    assert.equal(r.reason, "live-process", JSON.stringify(r));
    assert.ok(existsSync(mwt));
    shell.kill();
    await new Promise((r) => shell.once("exit", r));
    r = byBranch(await s2.backlog())["merge-unit"];
    assert.equal(r.action, "removed", JSON.stringify(r));
    assert.ok(branchExists(repo, "merge-unit"));
  }
});

test("idea-2253: worktreeInUse fails closed and sees git ops in progress", async (t) => {
  const { worktreeInUse, readProcessCwds } = await import("../server/team-worktrees.mjs");
  const { sanct, repo } = fixture(t, "vs-3470-2253b-");
  const wt = addWorktree(repo, sanct, "probe");
  age(wt);
  assert.equal(worktreeInUse(wt, { procCwds: () => [] }), null);
  assert.equal(worktreeInUse(wt, { procCwds: () => null }), "in-use-unknown");
  assert.equal(worktreeInUse(wt, { procCwds: () => { throw new Error("x"); } }), "in-use-unknown");
  assert.equal(worktreeInUse(wt, { procCwds: () => [join(wt, "sub", "dir")] }), "live-process");
  assert.equal(worktreeInUse(wt, { procCwds: () => [wt + "-other"] }), null, "a sibling prefix is not inside");
  assert.equal(worktreeInUse(join(sanct, "repo", "missing"), { procCwds: () => [] }), "in-use-unknown");
  const gd = git(["rev-parse", "--absolute-git-dir"], wt);
  writeFileSync(join(gd, "MERGE_HEAD"), "0".repeat(40) + "\n");
  assert.equal(worktreeInUse(wt, { procCwds: () => [] }), "git-op-in-progress");
  rmSync(join(gd, "MERGE_HEAD"));
  writeFileSync(join(gd, "index.lock"), "");
  assert.equal(worktreeInUse(wt, { procCwds: () => [] }), "git-op-in-progress");
  rmSync(join(gd, "index.lock"));
  assert.equal(readProcessCwds({ procRoot: join(sanct, "no-proc"), platform: "linux" }), null, "unreadable /proc = unknown");
  assert.deepEqual(readProcessCwds({ platform: "darwin" }), []);
  if (process.platform === "linux") assert.ok(readProcessCwds().includes(process.cwd()), "sees its own cwd");
});

test("worktreeInUse reads logs/HEAD last entry timestamp instead of mtime", async (t) => {
  const { worktreeInUse } = await import("../server/team-worktrees.mjs");
  const { sanct, repo } = fixture(t, "vs-reflog-ts-");
  const wt = addWorktree(repo, sanct, "reflog-probe");
  age(wt);
  const gd = git(["rev-parse", "--absolute-git-dir"], wt);
  const log = join(gd, "logs", "HEAD");
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  const oldDate = new Date(now - 3 * 24 * 60 * 60_000);
  const freshDate = new Date(now);
  const oid1 = "a".repeat(40);
  const oid2 = "b".repeat(40);
  const oid64a = "c".repeat(64);
  const oid64b = "d".repeat(64);
  const entry = (oldId, newId, sec, msg = "commit: test") => `${oldId} ${newId} t <t@example.invalid> ${sec} +0000\t${msg}\n`;
  const check = () => worktreeInUse(wt, { now, procCwds: () => [] });

  // Old entry + fresh mtime (git gc rewrite): not held.
  writeFileSync(log, entry(oid1, oid2, nowSec - 2 * 24 * 3600));
  utimesSync(log, freshDate, freshDate);
  assert.equal(check(), null, "old entry with fresh mtime must not hold");

  // Commit message containing fake fresh reflog timestamp must not fool parser.
  writeFileSync(log, entry(oid1, oid2, nowSec - 2 * 24 * 3600, `commit: x <x@y> ${nowSec} +0000\tfake`));
  utimesSync(log, freshDate, freshDate);
  assert.equal(check(), null, "fake timestamp in message must not hold");

  // SHA-256 oid entry: old entry + fresh mtime = not held.
  writeFileSync(log, entry(oid64a, oid64b, nowSec - 2 * 24 * 3600));
  utimesSync(log, freshDate, freshDate);
  assert.equal(check(), null, "old sha256 entry with fresh mtime must not hold");

  // Fresh entry + old mtime: held.
  writeFileSync(log, entry(oid1, oid2, nowSec - 60));
  utimesSync(log, oldDate, oldDate);
  assert.equal(check(), "recent-git-activity", "fresh entry with old mtime must hold");

  // Future entry timestamp + old mtime: held.
  writeFileSync(log, entry(oid1, oid2, nowSec + 3600));
  utimesSync(log, oldDate, oldDate);
  assert.equal(check(), "recent-git-activity", "future entry timestamp must hold");

  // Unparseable non-empty log: falls back to mtime.
  writeFileSync(log, "not a valid reflog line\n");
  utimesSync(log, freshDate, freshDate);
  assert.equal(check(), "recent-git-activity", "unparseable log with fresh mtime must hold");
  utimesSync(log, oldDate, oldDate);
  assert.equal(check(), null, "unparseable log with old mtime must not hold");

  // Non-empty whitespace-only log: falls back to mtime.
  writeFileSync(log, "   \n");
  utimesSync(log, freshDate, freshDate);
  assert.equal(check(), "recent-git-activity", "whitespace-only log with fresh mtime must hold");

  // Empty log + fresh mtime: no signal.
  writeFileSync(log, "");
  utimesSync(log, freshDate, freshDate);
  assert.equal(check(), null, "empty log with fresh mtime must not hold");

  // Missing log: no signal.
  rmSync(log);
  assert.equal(check(), null, "missing log must not hold");

  // Large log (> 4 KB tail): earlier fresh entry is ignored; last old entry governs.
  const bulk = entry(oid1, oid2, nowSec - 60, "commit: " + "x".repeat(200)).repeat(30);
  writeFileSync(log, bulk + entry(oid1, oid2, nowSec - 2 * 24 * 3600, "commit: final old"));
  utimesSync(log, freshDate, freshDate);
  assert.equal(check(), null, "tail last old entry overrides earlier fresh entries");

  // Single last entry longer than 4 KB tail window: expands to parse header.
  writeFileSync(log, entry(oid1, oid2, nowSec - 2 * 24 * 3600, "commit: " + "y".repeat(6000)));
  utimesSync(log, freshDate, freshDate);
  assert.equal(check(), null, "long last entry (> 4KB) expands tail window and parses old timestamp");

  writeFileSync(log, entry(oid1, oid2, nowSec - 60, "commit: " + "y".repeat(6000)));
  utimesSync(log, oldDate, oldDate);
  assert.equal(check(), "recent-git-activity", "long last entry (> 4KB) expands tail window and parses fresh timestamp");

  // Other activity files still use mtime.
  writeFileSync(log, entry(oid1, oid2, nowSec - 2 * 24 * 3600));
  utimesSync(log, oldDate, oldDate);
  const idx = join(gd, "index");
  utimesSync(idx, freshDate, freshDate);
  assert.equal(check(), "recent-git-activity", "index mtime still holds");
  utimesSync(idx, oldDate, oldDate);

  // Unreadable log (directory in place of logs/HEAD): fail closed.
  rmSync(log);
  mkdirSync(log);
  assert.equal(check(), "in-use-unknown", "unreadable logs/HEAD must fail closed");
});

test("idea-3470 backlog: report mode removes nothing but counts would-remove + would-free GB; apply removes an old merged clean tree never seen as a merge; branches survive", async (t) => {
  const { sanct, repo, elsewhere } = fixture(t, "vs-3470-backlog-");
  const old = addWorktree(repo, sanct, "unit-old");
  commitFile(old, "o.txt", "o");
  writeFile(old, "dist/big.bin", "x".repeat(50_000)); // untracked build output, counted in the freed bytes
  const unmerged = addWorktree(repo, sanct, "unit-unmerged");
  commitFile(unmerged, "u.txt", "u");
  const pinned = addWorktree(repo, sanct, "unit-pinned");
  commitFile(pinned, "p.txt", "p");
  merge(repo, "unit-old"); // merged BEFORE the server (the auto-sweep) started: the merge-driven tick never sees it
  merge(repo, "unit-pinned");
  writeFile(pinned, ".vs-keep", "");
  git(["update-ref", "refs/remotes/origin/master", "HEAD"], repo);
  for (const w of [old, unmerged, pinned]) age(w);

  const dryLogs = [];
  const dry = createWorktreeAutoSweep({ root: sanct, listAgents: async () => elsewhere, readRoster: () => elsewhere, log: (x) => dryLogs.push(x) });
  assert.deepEqual((await dry.tick()).results, [], "baseline tick: tips only, no backlog");
  const d = await dry.tick(); // first scheduled tick after start runs the backlog
  assert.equal(d.pass, "backlog");
  const dby = byBranch(d);
  assert.equal(dby["unit-old"].action, "would-remove");
  assert.ok(dby["unit-old"].bytes >= 50_000);
  assert.equal(dby["unit-unmerged"].reason, "unmerged");
  assert.equal(dby["unit-pinned"].reason, "pinned");
  assert.equal(d.removed, 0);
  assert.equal(d.metric.wouldRemove, 1);
  assert.ok(d.metric.wouldFreeBytes >= 50_000);
  assert.ok(existsSync(old) && existsSync(unmerged) && existsSync(pinned), "report mode removes nothing");
  const m = dryLogs.find((x) => x.startsWith("worktree-autosweep pass=backlog"));
  assert.match(m, /^worktree-autosweep pass=backlog mode=report considered=3 removed=0 would-remove=1 freed-gb=0\.00 would-free-gb=0\.\d\d kept=(pinned:1,unmerged:1|unmerged:1,pinned:1)$/, m);
  assert.ok(!dryLogs.some((x) => /would-remove repo=/.test(x)), "no per-unit lines for backlog-only would-removes");
  assert.equal((await dry.tick()).pass, undefined, "daily: no second backlog within the day");

  let hookCalls = 0;
  const logs = [];
  const sweep = createWorktreeAutoSweep({
    root: sanct,
    apply: true,
    listAgents: async () => elsewhere,
    readRoster: () => elsewhere,
    log: (x) => logs.push(x),
    afterBacklog: ({ metric }) => {
      hookCalls++;
      assert.equal(metric.removed, 1);
    },
  });
  const res = await sweep.backlog(); // the disk-low kick path: forced backlog, even on the first tick
  const by = byBranch(res);
  assert.equal(by["unit-old"].action, "removed", JSON.stringify(by["unit-old"]));
  assert.equal(existsSync(old), false);
  assert.ok(existsSync(unmerged) && existsSync(pinned));
  for (const b of ["unit-old", "unit-unmerged", "unit-pinned"]) assert.ok(branchExists(repo, b), `branch ${b} kept`);
  assert.equal(res.metric.removed, 1);
  assert.ok(res.metric.freedBytes >= 50_000);
  assert.equal(hookCalls, 1);
  assert.ok(logs.some((x) => /^worktree-autosweep removed repo=repo unit=unit-old .*branch-kept$/.test(x)), logs.join("\n"));
  assert.ok(logs.some((x) => /^worktree-autosweep pass=backlog mode=apply considered=3 removed=1 /.test(x)), logs.join("\n"));

  // retried each pass: the pin comes off, the next backlog pass removes it
  rmSync(join(pinned, ".vs-keep"));
  age(pinned);
  assert.equal(byBranch(await sweep.backlog())["unit-pinned"].action, "removed");
  assert.ok(branchExists(repo, "unit-pinned"));
});

test("idea-3470 backlog cadence: daily by the injected clock; an unreadable roster skips and retries next tick", async (t) => {
  const { sanct, repo, elsewhere } = fixture(t, "vs-3470-cadence-");
  const wt = addWorktree(repo, sanct, "unit-c");
  commitFile(wt, "c.txt", "c");
  merge(repo, "unit-c");
  age(wt);
  let clock = 1_000_000;
  let agents = null;
  const sweep = createWorktreeAutoSweep({ root: sanct, now: () => clock, listAgents: async () => agents, log: () => {} });
  await sweep.tick(); // baseline
  assert.deepEqual(await sweep.tick(), { skipped: "agents-unreadable" });
  agents = elsewhere;
  assert.equal((await sweep.tick()).pass, "backlog", "retried after the skip");
  clock += 60 * 60_000;
  assert.equal((await sweep.tick()).pass, undefined);
  clock += 24 * 60 * 60_000;
  assert.equal((await sweep.tick()).pass, "backlog");
  assert.ok(existsSync(wt), "report mode");
});

test("idea-3470 B: the backlog pass caps compile caches with dryRun=!apply and folds the GB into the metric line", async (t) => {
  const { root, sanct, repo, elsewhere } = fixture(t, "vs-3470-cache-");
  const wt = addWorktree(repo, sanct, "unit-k");
  commitFile(wt, "k.txt", "k");
  const cacheRoot = join(root, "tmp-roots"); // fixture roots only (TMPDIR), never the real ~/.cache roots
  const entry = join(cacheRoot, "unit-x", "node-compile-cache", "v22.1.0-x64-abc123-1000");
  writeFile(entry, "blob", "x".repeat(100_000));
  const old = new Date(Date.now() - 2 * 60 * 60_000);
  utimesSync(join(entry, "blob"), old, old);
  utimesSync(entry, old, old);
  const calls = [];
  const hook = compileCacheAfterBacklog({ roots: [cacheRoot], capBytes: 0, minAgeMs: 0 });
  const mk = (apply, logs, runHeavyOverride) =>
    createWorktreeAutoSweep({
      root: sanct,
      apply,
      listAgents: async () => elsewhere,
      readRoster: () => elsewhere,
      log: (x) => logs.push(x),
      afterBacklog: (ctx) =>
        hook({
          ...ctx,
          runHeavy:
            runHeavyOverride ??
            (async (name, args) => {
              calls.push({ name, dryRun: args.dryRun, roots: args.roots });
              return ctx.runHeavy(name, args);
            }),
        }),
    });

  const dryLogs = [];
  const d = await mk(false, dryLogs).backlog();
  assert.deepEqual(calls, [{ name: "compileCacheCap", dryRun: true, roots: [cacheRoot] }]);
  assert.ok(existsSync(entry), "report mode deletes nothing");
  assert.equal(d.metric.compileCache.dryRun, true);
  assert.ok(d.metric.compileCache.freedBytes >= 100_000);
  const dm = dryLogs.find((x) => x.startsWith("worktree-autosweep pass=backlog"));
  assert.match(dm, /mode=report .* cache-would-free-gb=0\.00 cache-gb=0\.00$/, dm);

  const logs = [];
  const a = await mk(true, logs).backlog();
  assert.deepEqual(calls[1], { name: "compileCacheCap", dryRun: false, roots: [cacheRoot] });
  assert.equal(existsSync(entry), false, "apply mode removes the old cache entry");
  assert.equal(a.metric.compileCache.removed, 1);
  assert.ok(logs.some((x) => /^worktree-autosweep pass=backlog mode=apply .* cache-freed-gb=0\.00 cache-gb=0\.00$/.test(x)), logs.join("\n"));

  // a failing cap never fails the pass: the metric line still logs, plus an error line
  const errLogs = [];
  const e = await mk(false, errLogs, async () => {
    throw new Error("boom");
  }).backlog();
  assert.equal(e.pass, "backlog");
  assert.ok(errLogs.some((x) => /^worktree-autosweep pass=backlog mode=report /.test(x) && !/cache-/.test(x)), errLogs.join("\n"));
  assert.ok(errLogs.includes("worktree-autosweep after-backlog error: boom"), errLogs.join("\n"));
  assert.equal(typeof AUTOSWEEP_HEAVY.compileCacheCap, "function");
});

test("idea-3482 L1: inUseProbe re-runs inside the runner lock after build-output delete, right before git worktree remove", async (t) => {
  const { removeSweptWorktree, sweepMergedWorktrees } = await import("../server/team-worktrees.mjs");
  const { acquireWorktreeRunLock } = await import("../runner/lock.mjs");
  const { runnerHome } = await import("../server/backend/runner-client.mjs");
  const { sanct, repo, elsewhere } = fixture(t, "vs-3482-l1-");

  // 1. Direct removeSweptWorktree: folder becomes busy during build-output delete; probe runs inside the runner lock.
  const wt1 = addWorktree(repo, sanct, "unit-busy-direct");
  commitFile(wt1, "a.txt", "a");
  merge(repo, "unit-busy-direct");
  writeFile(wt1, "dist/out.js", "built");
  let busy = false;
  let lockHeldOnFirstProbe = false;
  let lockHeldOnSecondProbe = null;
  let probeCalls = 0;
  const r1 = removeSweptWorktree(repo, wt1, {
    buildOutput: ["dist/"],
    onListed: () => { busy = true; },
    inUseProbe: () => {
      probeCalls++;
      const tryLock = acquireWorktreeRunLock(join(runnerHome(process.env), "agents"));
      const held = tryLock === null;
      tryLock?.();
      if (probeCalls === 1) lockHeldOnFirstProbe = held;
      else lockHeldOnSecondProbe = held;
      return busy ? "live-process" : null;
    },
  });
  assert.deepEqual(r1, { removed: false, reason: "live-process" });
  assert.equal(lockHeldOnFirstProbe, true, "first inUseProbe must run while the runner lock is held (before atomic move)");
  assert.equal(lockHeldOnSecondProbe, false, "idea-2785 M1: runner lock must be released before slow build-output delete");
  assert.ok(existsSync(wt1), "worktree that became busy during build-output delete must be restored and kept");

  // Throwing inUseProbe fails closed ("in-use-unknown").
  const rErr = removeSweptWorktree(repo, wt1, {
    inUseProbe: () => { throw new Error("probe boom"); },
  });
  assert.deepEqual(rErr, { removed: false, reason: "in-use-unknown" });
  assert.ok(existsSync(wt1));

  // 2. sweepMergedWorktrees: first probe passes, second probe (inside runner lock after build-output delete) reports busy.
  const wt2 = addWorktree(repo, sanct, "unit-busy-sweep");
  commitFile(wt2, "b.txt", "b");
  merge(repo, "unit-busy-sweep");
  age(wt2);
  writeFile(wt2, "dist/out.js", "built");
  let calls = 0;
  const sw = sweepMergedWorktrees(repo, {
    apply: true,
    liveCwds: elsewhere.map((a) => a.cwd),
    sanctuaryRoot: sanct,
    only: (wt) => wt.branch === "unit-busy-sweep",
    inUseProbe: () => (++calls >= 2 ? "live-process" : null),
  });
  const item = sw.results.find((x) => x.branch === "unit-busy-sweep");
  assert.equal(item.action, "kept", JSON.stringify(item));
  assert.equal(item.reason, "live-process", JSON.stringify(item));
  assert.equal(calls, 2, "inUseProbe must run both before removal and again inside the runner lock");
  assert.ok(existsSync(wt2), "swept worktree that became busy must be kept");
});

test("idea-3482 L2: default 6h GIT_ACTIVITY_HOLD_MS holds recent merged worktrees on both merge tick and sweep --apply, then removes once older than 6h", async (t) => {
  const { GIT_ACTIVITY_HOLD_MS, sweepAllRepos, worktreeInUse } = await import("../server/team-worktrees.mjs");
  assert.equal(GIT_ACTIVITY_HOLD_MS, 6 * 60 * 60_000);
  const { sanct, repo, elsewhere } = fixture(t, "vs-3482-l2-");

  // 1. Merge tick with default gitActivityMs (omitted -> GIT_ACTIVITY_HOLD_MS = 6h).
  const wtMerge = addWorktree(repo, sanct, "unit-hold-merge");
  commitFile(wtMerge, "m.txt", "m");
  age(wtMerge, 60 * 60_000); // 1h old: within the 6h hold
  const sweep = createWorktreeAutoSweep({
    root: sanct,
    apply: true,
    backlogEveryMs: Infinity,
    listAgents: async () => elsewhere,
    readRoster: () => elsewhere,
    log: () => {},
  });
  await sweep.tick(); // baseline
  merge(repo, "unit-hold-merge");
  const mergeRes = byBranch(await sweep.tick())["unit-hold-merge"];
  assert.equal(mergeRes.action, "kept", JSON.stringify(mergeRes));
  assert.equal(mergeRes.reason, "recent-git-activity", JSON.stringify(mergeRes));
  assert.ok(existsSync(wtMerge), "merge tick keeps a merged tree within the default 6h git-activity hold");

  // Once aged past 6h, the default hold expires and the tree is removed (branch kept).
  age(wtMerge, GIT_ACTIVITY_HOLD_MS + 60_000);
  const afterHold = byBranch(await sweep.backlog())["unit-hold-merge"];
  assert.equal(afterHold.action, "removed", JSON.stringify(afterHold));
  assert.equal(existsSync(wtMerge), false);
  assert.ok(branchExists(repo, "unit-hold-merge"));

  // 2. CLI `vs worktree sweep --apply` path: sweepAllRepos with default worktreeInUse(p) (activityMs omitted -> 6h).
  const wtCli = addWorktree(repo, sanct, "unit-hold-cli");
  commitFile(wtCli, "c.txt", "c");
  merge(repo, "unit-hold-cli");
  age(wtCli, 60 * 60_000); // 1h old: within the 6h hold
  const cliHeld = sweepAllRepos({
    root: sanct,
    apply: true,
    liveCwds: elsewhere.map((a) => a.cwd),
    inUseProbe: (p) => worktreeInUse(p),
  });
  const cliItem1 = cliHeld.repos[0].results.find((x) => x.branch === "unit-hold-cli");
  assert.equal(cliItem1.action, "kept", JSON.stringify(cliItem1));
  assert.equal(cliItem1.reason, "recent-git-activity", JSON.stringify(cliItem1));
  assert.ok(existsSync(wtCli), "sweep --apply keeps a merged tree within the default 6h git-activity hold");

  age(wtCli, GIT_ACTIVITY_HOLD_MS + 60_000);
  const cliDone = sweepAllRepos({
    root: sanct,
    apply: true,
    liveCwds: elsewhere.map((a) => a.cwd),
    inUseProbe: (p) => worktreeInUse(p),
  });
  const cliItem2 = cliDone.repos[0].results.find((x) => x.branch === "unit-hold-cli");
  assert.equal(cliItem2.action, "removed", JSON.stringify(cliItem2));
  assert.equal(existsSync(wtCli), false);
  assert.ok(branchExists(repo, "unit-hold-cli"));
});
